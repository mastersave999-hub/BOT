import { canUseMagicTypeThisTurn, hasUsedOncePerGame, isAvatarLockedByArthurThisTurn, isHospitalRestrictedThisTurn, recordMagicTypeUsage } from './gameRules';
import { avatarHasSymbol } from './layers';
import type { Card, ContinuousPowerEffect, MagicSubtype } from './types';
import { resolveEffectPlan, type EffectCondition, type EffectCost, type EffectDefinition, type EffectPlan } from './effectResolver';
import type { GameState } from './types';
import type { TriggerAbility } from './triggerEngine';
import type { GameEvent } from './gameEvents';

export type CardTextEffect =
  | { kind: 'draw_self'; count: number }
  | { kind: 'modify_power'; amount: number; target: 'selected_avatar' | 'source_avatar'; duration: CardTextDuration }
  | { kind: 'schedule_avatar_destruction'; target: 'selected_avatar'; phase: 'END' }
  | { kind: 'set_power'; value: number; target: 'selected_avatar'; duration: CardTextDuration }
  | { kind: 'change_symbol'; symbol: string; target: 'selected_avatar'; duration: CardTextDuration }
  | { kind: 'change_control'; target: 'selected_avatar'; duration: CardTextDuration }
  | { kind: 'flip_life'; face: 'up' | 'down'; count: number; player: 'self' | 'opponent'; allowWhileCritical: boolean; random?: boolean }
  | { kind: 'search_deck_to_hand'; cardType: string; name: NameReference; count: number; shuffle: boolean }
  | { kind: 'search_deck_or_hell_to_hand'; cardType: string; name: NameReference; count: number }
  | {
      kind: 'recover_from_hell';
      cardType: 'Avatar' | 'Construct' | 'Magic';
      magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
      name?: NameReference;
      alternateNames?: NameReference[];
      count: number;
      destination: 'hand' | 'deck_top' | 'deck_bottom' | 'banish' | 'magicZone';
      gemAtLeast?: number;
      costAtLeast?: number;
      costAtMost?: number;
      excludeOnlyOne?: boolean;
      fromOpponentHell?: boolean;
      destinationPlayerId?: 'self';
      renameTo?: string;
      setSymbolTo?: string;
    }
  | { kind: 'summon_from_hell'; cardType: 'Avatar'; name?: NameReference; symbol?: string; powerAtMost?: number; count: 1; rested: boolean }
  | { kind: 'destroy_avatar' | 'bounce_avatar' | 'banish_avatar'; target: 'selected_avatar' | 'event_subject' }
  | { kind: 'destroy_construct' | 'bounce_construct' | 'banish_construct'; target: 'selected_construct' }
  | { kind: 'return_to_deck'; target: 'selected_card'; count: number; position: 'shuffle' | 'top' | 'bottom' }
  | { kind: 'sacrifice_avatar'; target: 'selected_avatar' }
  | { kind: 'scout_cards'; count: number; destination?: 'hand' | 'hell' | 'deck'; deckPosition?: 'top' | 'bottom'; selectionMin?: number; selectionMax?: number; selectionSelector?: CardTextSelector; unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle'; bottomOrderAllowed?: boolean }
  | { kind: 'mill_self'; count: number }
  | { kind: 'cancel_pending_magic' }
  | { kind: 'grant_keyword'; keyword: string; target: 'selected_avatar' | 'source_avatar' | 'all_own_avatars'; expiresAtTurnNumberOffset?: number }
  | { kind: 'relocate_to_magic_zone'; target: 'selected_avatar' | 'source_avatar' }
  | { kind: 'schedule_delayed_self_summon' }
  | { kind: 'swap_cost_power'; target: 'selected_avatar'; duration: 'END_OF_BATTLE' }
  | { kind: 'destroy_magic_or_land_card' }
  | { kind: 'bounce_from_magic_zone'; target: 'selected_avatar' }
  | { kind: 'suppress_ready_after_attack' }
  | { kind: 'grant_destruction_shield'; attackerPowerLessThan?: number; sourceCardType?: 'Magic' }
  | { kind: 'grant_control_change_immunity' }
  | { kind: 'reset_both_hands_and_draw'; count: number }
  | { kind: 'blank_avatar_abilities'; targetScope: 'ALL_FIELD' | 'SINGLE'; target?: 'selected_avatar' }
  | { kind: 'hospital_recover_from_hell' }
  | { kind: 'survival_book_summon' }
  | { kind: 'apply_alien_restriction_emblem' }
  | { kind: 'bt09_020_hand_summon' }
  | { kind: 'gal_capture_opponent_avatar'; target: 'selected_avatar' }
  | { kind: 'summon_servant_from_magic_zone'; target: 'selected_avatar' }
  | { kind: 'bt06_014_last_words_send_servant' }
  | { kind: 'kd01_015_choice' }
  | { kind: 'kd04_020_battle_mod_recover' }
  | { kind: 'bt09_061_watch_battle_win'; target: 'selected_avatar' }
  | { kind: 'prevent_avatar_destruction'; target: 'event_subject' }
  | { kind: 'equip_from_hell_to_self'; cardType?: 'Avatar'; nameIncludes: string; excludeExactName?: string; count: 1 }
  | { kind: 'modify_power_if_battling_color'; color: string; amount: number; duration: 'END_OF_BATTLE' }
  | { kind: 'bt09_026_black_cat_ability' }
  | { kind: 'bt11_003_negate_opponent_ability' }
  | { kind: 'modify_power_per_named_avatar'; names: string[]; amountPerCard: number; target: 'source_avatar'; duration: 'END_OF_TURN' }
  | { kind: 'equip_self_from_hell'; targetNames: string[]; exactTargetName?: boolean; millCount?: number }
  | { kind: 'change_battle_opponent_color'; color: string; duration: 'END_OF_BATTLE' }
  | { kind: 'bt11_024_penguin_hut_end_turn' }
  | { kind: 'bt11_057_shining_world'; target: 'selected_avatar' }
  | { kind: 'bt11_064_evolve_sir_nat' }
  | { kind: 'cc02_011_tutankhamun_juti' }
  | { kind: 'sd06_014_go_monty'; target: 'event_subject' }
  | { kind: 'bt02_012_jack_juti' }
  | { kind: 'bt07_028_wake_self' }
  | { kind: 'kd02_001_hand_summon' }
  | { kind: 'kd02_001_board_wipe' }
  | { kind: 'kd02_002_lilith_recover' }
  | { kind: 'kd02_005_doctor_juti' }
  | { kind: 'kd02_006_attack_mill' }
  | { kind: 'kd02_014_blood_pact' }
  | { kind: 'kd02_020_hell_gate' }
  | { kind: 'virus_summon_from_dark_dimension' }
  | { kind: 'bt11_020_blaster_last_words' }
  | { kind: 'bt11_021_trojan_summon' }
  | { kind: 'bt11_022_creeper_attack' }
  | { kind: 'bt11_059_install_drive' }
  | { kind: 'bt11_060_hijack_react'; target: 'event_subject' }
  | { kind: 'bt11_069_malware_zone' }
  | { kind: 'bt09_030_lapine_hell_activate' }
  | { kind: 'bt09_031_lucene_copy_magic' }
  | { kind: 'bt06_049_generals_secret_plan' }
  | { kind: 'bt08_039_rotc_king_scout' }
  | { kind: 'cc01_019_silent_lieutenant_lock'; target: 'opponent_avatar' }
  | { kind: 'bt05_074_free_summon_cost4'; color?: string }
  | { kind: 'bt05_059_black_code' }
  | { kind: 'super_air_plane_summon' }
  | { kind: 'cc03_019_mammoth_juti' }
  | { kind: 'cc03_019_mammoth_last_words' }
  | { kind: 'cc03_020_tony_juti' }
  | { kind: 'cc03_044_bkk_moon'; target: 'opponent_avatar' }
  | { kind: 'declare_alternative_win'; reason: string; conditionKind: 'DARK_DIMENSION_EVIL_SPIRITS' | 'SHINING_JOURNEY_TRIPTIKA' }
  | { kind: 'guess_top_deck_police'; variant: 'BT07_034' | 'BT07_035' }
  | { kind: 'bt01_042_ricky_counterfeiter'; target: 'selected_avatar' }
  | { kind: 'bt10_038_attack_banish_top2' }
  | { kind: 'bt06_022_hell_summon' }
  | { kind: 'cc02_002_hell_summon' }
  | { kind: 'prmo_114_hand_summon' }
  | { kind: 'bt06_023_sac_mill_summon_bank' }
  | { kind: 'bt10_021_modal_search' }
  | { kind: 'bt07_058_bank_portal' }
  | { kind: 'bt12_056_discard_all_draw' }
  | { kind: 'sl02_003_attack_discard' }
  | { kind: 'cc02_035_ecycle' }
  | { kind: 'bt12_017_juti' }
  | { kind: 'bt12_016_hitter_summon' }
  | { kind: 'bt12_065_himlein_redirect' }
  | { kind: 'bt09_032_wendigo_hand_summon' }
  | { kind: 'bt09_032_wendigo_wipe' }
  | { kind: 'rm01_021_manao_hand_summon' }
  | { kind: 'mango_last_words_to_magic_zone' }
  | { kind: 'bt10_040_juti' }
  | { kind: 'bt10_041_end_phase' }
  | { kind: 'bt10_063_mango_roots'; target: 'opponent_field' }
  | { kind: 'bt11_070_mango_land_recover' }
  | { kind: 'bt12_046_juti' }
  | { kind: 'bt12_047_attack_wake' }
  | { kind: 'cc01_050_sd_plaza' }
  | { kind: 'cc03_021_hand_summon' }
  | { kind: 'prmo_140_magic_zone_summon' }
  | { kind: 'prmo_140_juti' }
  | { kind: 'prmo_140_summon_from_magic_zone' }
  | { kind: 'prmo_153_juti' }
  | { kind: 'bt02_006_rich_man_negate' }
  | { kind: 'bt03_057_expensive_kingdom_search' }
  | { kind: 'bt10_003_modal_search' }
  | { kind: 'bt10_003_unite_buff' }
  | { kind: 'bt10_013_juti' }
  | { kind: 'bt10_013_unite_summon' }
  | { kind: 'bt10_032_hell_summon' }
  | { kind: 'bt10_047_unite_wake' }
  | { kind: 'rm01_011_juti' }
  | { kind: 'rm01_011_mod_scout_mill' }
  | { kind: 'cc03_049_on_equip_destroy_magic' }
  | { kind: 'cc03_049_attack_discard2_wake' }
  | { kind: 'kd04_017_micro_plaza_search' }
  | { kind: 'kd04_004_proto_migraine_evolve'; attackOnly?: boolean }
  | { kind: 'cc03_004_hand_summon_attach_mod' }
  | { kind: 'cc03_004_battle_start_evolve' }
  | { kind: 'cc01_045_shop_rule' }
  | { kind: 'kd04_001_critical_migraine_modal' }
  | { kind: 'kd04_012_grant_battle_all' }
  | { kind: 'kd04_012_hell_exile_attach_mods' }
  | { kind: 'bt10_031_modal' }
  | { kind: 'bt07_027_bgn_juti' }
  | { kind: 'bt12_042_juti_equip' }
  | { kind: 'bt07_061_end_show_bounce'; target: 'event_subject' }
  | { kind: 'cc01_046_zero_base_power'; target: 'selected_avatar' }
  | { kind: 'bt02_043_rps_destroy' }
  | { kind: 'cc03_001_shiva_juti' }
  | { kind: 'cc03_001_shiva_destroy_and_buff' }
  | { kind: 'cc03_003_indra_field_scout' }
  | { kind: 'cc03_003_indra_hell_end' }
  | { kind: 'bt10_001_ganesha_negate' }
  | { kind: 'bt09_001_shiva_wheelchair_summon' }
  | { kind: 'cc03_042_equivalent_exchange' }
  | { kind: 'bt06_004_naga_match_power' }
  | { kind: 'bt07_001_flip_own_life_activate' }
  | { kind: 'bt05_004_tristan_destroy_field' }
  | { kind: 'bt05_014_lancelot_juti' }
  | { kind: 'rm01_006_arthur_juti' }
  | { kind: 'bt10_057_one_two_two' }
  | { kind: 'bt01_020_shrine_juti' }
  | { kind: 'bt03_044_pee_shrine' }
  | { kind: 'cc01_007_end_street_juti' }
  | { kind: 'cc01_014_wutatu_equip' }
  | { kind: 'prmo_059_beam' }
  | { kind: 'sd02_016_very_fat_man' }
  | { kind: 'bt09_012_handsome_kui_juti' }
  | { kind: 'bt09_013_handsome_hall_juti' }
  | { kind: 'bt09_014_handsome_nai_juti' }
  | { kind: 'ody1_026_ricky_friend_juti' };
export type CardTextKeywordSpec = {
  keyword: CardTextKeyword;
  kind: 'COMBAT_KEYWORD' | 'TRIGGER' | 'ACTIVATED' | 'CONTINUOUS' | 'ONCE_PER_TURN' | 'INHERENT_RULE';
  event?: string;
  partnerName?: string;
};
export type CardTextStatus = 'PARSED_READY' | 'UNSUPPORTED' | 'AMBIGUOUS';
export type CardTextKeyword =
  | 'จุติ' | 'คำสั่งเสีย' | 'พอดี' | 'สอดแนม' | 'ธรณีสูบ' | 'เลือกปฏิบัติ'
  | 'สามัคคี' | 'โล่มนุษย์' | 'เตะไข่' | 'ลูกฮึด' | 'แทงหลัง' | 'เนรเทศ'
  | 'เทิร์นละครั้ง' | 'ต่อเนื่อง' | 'สั่งใช้' | 'อัตโนมัติ' | 'คู่หู';
export type NameReference =
  | { kind: 'quoted-word'; value: string; matching: 'DELIMITED_WORD_SEQUENCE' }
  | { kind: 'exact-name'; value: string; matching: 'EXACT_CARD_NAME' };
export type CardTextZone = 'บนสนาม' | 'ในนรก' | 'จาก Deck' | 'บนมือ' | 'LIFE' | 'Magic Zone' | 'Avatar Zone' | 'Construct Zone';
export type CardTextCondition =
  | { kind: 'avatar_name'; controller: 'self' | 'opponent'; name: NameReference }
  | { kind: 'avatar_symbol'; controller: 'self' | 'opponent'; symbol: string }
  | { kind: 'hell_count'; controller: 'self' | 'opponent'; minimum: number; cardType?: string; nameIncludes?: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'zone_count'; controller: 'self' | 'opponent'; zone: 'avatarZone' | 'hand' | 'lifeDeck'; comparison: 'at_least' | 'at_most'; value: number }
  | { kind: 'construct_name'; controller: 'self' | 'opponent'; name: NameReference }
  | { kind: 'critical'; controller: 'self' | 'opponent' };
export type CardTextSelector = {
  controller: 'self' | 'opponent' | 'either';
  cardTypes: string[];
  zones: CardTextZone[];
  name?: NameReference;
  /** Any-of name-substring matches (e.g. BT11-033 scouts "ไอ้นัท", "เซอร์นัท", or "อัศวินตลิ่งชัน"). */
  alternateNames?: string[];
  symbol?: string;
  cost?: { comparison: 'at_most' | 'at_least'; value: number };
  /** Wake/Rest requirement printed on the target ("มีสภาพนอน" / "สภาพตื่น"). */
  rested?: boolean;
  /** Combat keywords the target must have (e.g. "ที่มี สามัคคี , เตะไข่ …"). */
  keywords?: string[];
  colors?: string[];
};
export type CardTextEquipRestriction =
  | { kind: 'NAME'; name: NameReference }
  | { kind: 'SYMBOL'; symbol: string }
  | { kind: 'TEXT_BOX'; phrase: string }
  | { kind: 'RULES'; name?: NameReference; symbol?: string; color?: string; textBox?: string };
export type CardTextDuration = 'END_OF_BATTLE' | 'END_OF_ATTACK' | 'END_OF_TURN' | 'NEXT_DRAW_PHASE' | 'PERMANENT';
export type CardTextCost =
  | { kind: 'discard_from_hand'; count: number; selector?: CardTextSelector }
  | { kind: 'sacrifice_avatar'; count: number; selector?: CardTextSelector }
  | { kind: 'mill'; count: number }
  | { kind: 'banish'; count: number; selector?: CardTextSelector }
  | { kind: 'flip_life'; face: 'up' | 'down'; count: number }
  | { kind: 'destroy_avatar_in_magic_zone'; count: number; selector?: CardTextSelector };
export type CardTextTiming = {
  frequency?: 'ONCE_PER_TURN';
  mode?: 'CONTINUOUS' | 'ACTIVATED' | 'AUTOMATIC';
  event?: string;
  actorRelation?: 'SELF' | 'OPPONENT';
  eventSubject?: 'SOURCE' | 'SOURCE_OR_TARGET';
  phase?: 'DRAW' | 'MAIN' | 'BATTLE' | 'END';
  requiresExactGemPaid?: boolean;
  requiresPaidCost?: boolean;
};
export interface ParsedCardTextClause {
  source: string;
  costText?: string;
  effectText: string;
  costEffectSeparator: ':' | null;
  keywords: CardTextKeyword[];
  keywordSpecs: CardTextKeywordSpec[];
  timing: CardTextTiming;
  cost?: CardTextCost;
  conditions: CardTextCondition[];
  selector?: CardTextSelector;
  equipRestriction?: CardTextEquipRestriction;
  attachedPowerModifier?: number;
  attachedEndPhaseReady?: boolean;
  /** The clause is a complete inherent rule executed outside the effect plan. */
  recognizedInherentRule?: boolean;
  duration?: CardTextDuration;
  quotedReferences: NameReference[];
  exactNameReferences: NameReference[];
  effects: CardTextEffect[];
  unresolved: string[];
}
export interface CardNameRules {
  secondaryNames: string[];
  additionalPrimaryNames: string[];
}
export interface CardTextAdapterResult {
  status: CardTextStatus;
  reason?: string;
  attributes: Omit<Card, 'mainEffect' | 'imageUrl'>;
  ruleTexts: string[];
  nameRules: CardNameRules;
  clauses: ParsedCardTextClause[];
  continuousEffects: ContinuousPowerEffect[];
  magicUse: { abilityConsumesMagicType?: MagicSubtype; magicSubtypeOverride?: MagicSubtype };
}

const KEYWORDS: CardTextKeyword[] = [
  'จุติ', 'คำสั่งเสีย', 'พอดี', 'สอดแนม', 'ธรณีสูบ', 'เลือกปฏิบัติ', 'สามัคคี', 'โล่มนุษย์',
  'เตะไข่', 'ลูกฮึด', 'แทงหลัง', 'เนรเทศ', 'เทิร์นละครั้ง', 'ต่อเนื่อง', 'สั่งใช้', 'อัตโนมัติ', 'คู่หู'
];
const MAGIC_TYPES: Record<string, MagicSubtype> = { Normal: 'Normal', Modification: 'Modification', React: 'React', Land: 'Land' };
const AMBIGUOUS_WORDING = /(?:ตัวอะไรสักอย่าง|ตามเงื่อนไขที่ไม่ระบุ|ไม่ชัดเจน|หรือไม่ก็แล้วแต่)/;
const FLAVOR_VANILLA_TEXTS = new Set(['ตัวอะไรสักอย่างที่คล้ายกระต่ายและกินเก่ง']);
const EVENT_HEADERS: Array<[RegExp, string]> = [
  [/เมื่อทำลาย Avatar จากการต่อสู้/, 'AVATAR_DESTROYED_IN_BATTLE'], [/เมื่อจบการต่อสู้/, 'BATTLE_ENDED'],
  [/เมื่อฝ่ายตรงข้าม[^:]*ใช้[^:]*Magic|เมื่ออีกฝ่าย[^:]*ใช้[^:]*Magic/i, 'MAGIC_PLAYED'],
  [/เมื่อฝ่ายตรงข้าม[^:]*ใช้\s*\{react\}/i, 'MAGIC_PLAYED'],
  [/เมื่อ[^:]*ใช้[^:]*Magic(?:\s+Card)?/i, 'MAGIC_PLAYED'],
  [/เมื่อฝ่ายตรงข้าม[^:]*ประกาศโจมตี/, 'ATTACK_DECLARED'],
  [/เมื่อฝ่ายตรงข้าม[^:]*อัญเชิญ[^:]*Avatar|เมื่ออีกฝ่าย[^:]*อัญเชิญ[^:]*Avatar/, 'AVATAR_SUMMONED'],
  [/เมื่อ(?:มี\s*)?Avatar[^:]*อัญเชิญลงมาบนสนาม/, 'AVATAR_SUMMONED'],
  [/เมื่อ\s+Avatar\s+(?:ที่สวมใส่การ์ดใบนี้|ใบนี้|ตัวนี้)\s*โจมตี/, 'ATTACK_DECLARED'], [/เมื่อโจมตี/, 'ATTACK_DECLARED'], [/เมื่อต่อสู้/, 'BATTLE_STARTED'],
  [/เมื่อจบเทิร์น/i, 'TURN_ENDED'], [/ในช่วง End Phase/i, 'PHASE_STARTED'], [/ก่อนเริ่ม Main Phase/, 'BEFORE_MAIN_PHASE'],
  [/เมื่อหงาย LIFE Card|เมื่อ LIFE Card ถูกหงาย/, 'LIFE_REVEALED'],
  [/^\s*จุติ(?=\s|\(|:)|จุติ(?:\s*\(|\s*:)/, 'AVATAR_SUMMONED'], [/คำสั่งเสีย(?:\s*\(|\s*:)/, 'AVATAR_DESTROYED'],
  [/พอดี\s*\(/, 'EXACT_COST'],
  [/เมื่อเข้าสู่สถานะ\s*(?:\[\s*Link\s*\]|\{\s*[Ss]ymbol\s+คู่หู\s*\}|คู่หู)/, 'DUO_ENTERED'],
  [/ก่อนเริ่ม Main Phase|เมื่อเริ่มต้น Main Phase|ใน Main Phase ถัดไป|ในช่วง Main Phase/i, 'PHASE_STARTED'],
  [/ในช่วง Draw Phase|Draw Phase/i, 'PHASE_STARTED'], [/ในช่วง End Phase|End Phase/i, 'PHASE_STARTED']
];

function splitCostEffect(source: string): { costText?: string; effectText: string; separator: ':' | null } {
  const conditionalPrefix = source.match(/^(?:ถ้า|หาก)\s*([\s\S]+?)\s*:\s*([\s\S]+)$/);
  if (conditionalPrefix) return { effectText: conditionalPrefix[2].trim(), separator: null };
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '"') quoted = !quoted;
    if (source[index] === ':' && !quoted) {
      const costText = source.slice(0, index).trim();
      const effectText = source.slice(index + 1).trim();
      if (costText && effectText) {
        const costPayload = costText.replace(/^(?:จุติ|คำสั่งเสีย|พอดี|เทิร์นละครั้ง|ต่อเนื่อง|สั่งใช้|อัตโนมัติ)\\s*/g, '').trim();
        const hasCostVerb = /ทิ้ง|เซ่นไหว้|ธรณีสูบ|เนรเทศ|จ่าย|หงาย|คว่ำ/.test(costPayload);
        const isTimingHeader = /^(?:จุติ|คำสั่งเสีย|พอดี|เทิร์นละครั้ง|ต่อเนื่อง|สั่งใช้|อัตโนมัติ|เมื่อ|ก่อนเริ่ม)/.test(costText);
        const isEventHeader = /^(?:จุติ|คำสั่งเสีย|พอดี|เมื่อ|ก่อนเริ่ม)/.test(costText);
        // "เลือก Avatar … : <effect>" on a Magic card declares the spell's target,
        // not a payment; the whole text stays effect text and the selector is
        // parsed from the full clause (e.g. "ร้อนมากก็เปิดหน้าต่างสิว๊ากกกก").
        if (/^เลือก\s/.test(costText) && !hasCostVerb) return { effectText: source.trim(), separator: null };
        // "จุติ ทำลาย Avatar … : Avatar ใบนี้ POWER +3" (คุณเก่งพลังช้าง): the
        // destruction inside the จุติ header is part of the ability, not a
        // droppable prefix — keep the whole clause as effect text.
        if (isEventHeader && /ทำลาย\s*Avatar/.test(costText)) return { effectText: source.trim(), separator: null };
        if (isEventHeader || (isTimingHeader && !hasCostVerb)) return { effectText, separator: null };
        return { costText, effectText, separator: ':' };
      }
      return { effectText: source.trim(), separator: null };
    }
  }
  return { effectText: source.trim(), separator: null };
}

export function createNameReference(value: string, quoted: boolean): NameReference {
  const normalized = value.trim();
  return quoted ? { kind: 'quoted-word', value: normalized, matching: 'DELIMITED_WORD_SEQUENCE' }
    : { kind: 'exact-name', value: normalized, matching: 'EXACT_CARD_NAME' };
}

/** Rule Book 3.2 p.13: quoted names match a delimited word sequence; unquoted names match exactly. */
export function parseCardNameRules(card: Pick<Card, 'mainEffect'>): CardNameRules {
  const source = (card.mainEffect ?? '').normalize('NFC').replace(/<br\s*\/?\s*>/gi, '\n');
  const secondaryNames = [...source.matchAll(/#\s*(?:การ์ด|Avatar)\s*ใบนี้\s*นับ(?:ว่า)?เป็น(?:ชื่อ)?\s*["“]([^"”]+)["”]/g)].map(match => match[1].trim());
  const additionalPrimaryNames = [...source.matchAll(/#\s*การ์ดใบนี้นับเป็นชื่อ\s*([^\n<>,:：]+?)(?=\s+ซึ่ง|\s+และการ์ด|\s*$|[.。])/g)]
    .map(match => match[1].trim().replace(/[.。]+$/, '').trim()).filter(Boolean);
  return { secondaryNames: [...new Set(secondaryNames)], additionalPrimaryNames: [...new Set(additionalPrimaryNames)] };
}

export function matchesCardName(cardName: string, reference: NameReference, aliases: CardNameRules = { secondaryNames: [], additionalPrimaryNames: [] }): boolean {
  const candidateNames = [cardName, ...aliases.additionalPrimaryNames,
    ...(reference.kind === 'quoted-word' ? aliases.secondaryNames : [])];
  if (reference.kind === 'exact-name') return candidateNames.some(name => name.trim() === reference.value);
  const escape = reference.value.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
  const matcher = new RegExp(`(?:^|[\\s\\p{P}])${escape}(?=$|[\\s\\p{P}])`, 'u');
  const allowsThaiCompound =
    reference.value.length >= 5 ||
    reference.value === 'นาค' ||
    reference.value === 'ทหาร' ||
    reference.value === 'ผู้กล้า';
  return candidateNames.some(name => matcher.test(name) || (allowsThaiCompound && name.includes(reference.value)));
}

function parseEffectSelector(source: string): CardTextSelector | undefined {
  const selected = source.match(/(?:เลือก|หยิบ|นำ)\s*((?:Avatar|Construct|Magic|LIFE Card)[^:\n]{0,140}?\d+\s*ใบ(?:\s+ใน\s+Avatar Zone)?(?:\s+ที่มี[^:\n]{0,100}?(?=\s+(?:นำ|ทำลาย|เปลี่ยน|มาไว้|ได้รับ|POWER)|$))?)/);
  const targetText = selected?.[1] ?? source;
  return parseSelector(targetText);
}

function parseSelector(source: string): CardTextSelector | undefined {
  const cardTypes = ['Avatar', 'Construct', 'Magic', 'LIFE Card'].filter(type => source.includes(type));
  const zones: CardTextZone[] = (['บนสนาม', 'ในนรก', 'จาก Deck', 'บนมือ', 'LIFE'] as CardTextZone[]).filter(zone => source.includes(zone));
  // Only the Magic Zone needs a zone-specific label today (Magic-Zone destroy /
  // relocation targets); Avatar/Construct Zone mentions keep the broad บนสนาม label.
  if (/Magic Zone/.test(source) && !zones.includes('Magic Zone')) zones.push('Magic Zone');
  if (/Avatar Zone|Construct Zone|Magic Zone/.test(source) && !zones.includes('บนสนาม')) zones.push('บนสนาม');
  const keywords = ['สามัคคี', 'เตะไข่', 'โล่มนุษย์', 'คำสั่งเสีย', 'ลูกฮึด', 'แทงหลัง']
    .filter(keyword => new RegExp(`ที่มี[^:]{0,60}?${keyword}`).test(source));
  const quoted = source.match(/"([^\\"]+)"/);
  const exact = source.match(/ชื่อ\s+([^\"“”{},:()]+?)(?=\s+(?:\d+\s*ใบ|จาก|บน|ได้|เท่านั้น)|[,.:：]|$)/);
  const symbol = source.match(/\{\s*symbol\s+([^}]+)\}/i) ?? source.match(/\bSymbol\s+(?!เดียวกับ|ที่|ของ)([^,\s}]+)/i);
  const costAtMost = source.match(/Cost\s*(?:หรือต่ำกว่า|ไม่เกิน|ไม่เกินกว่า)\s*(\d+)/i) ?? source.match(/Cost\s+(\d+)\s*(?:หรือต่ำกว่า)/i);
  const costAtLeast = source.match(/Cost\s*(?:หรือสูงกว่า|ไม่น้อยกว่า|ขึ้นไป)\s*(\d+)/i) ?? source.match(/Cost\s+(\d+)\s*(?:หรือสูงกว่า)/i);
  const cost = costAtMost
    ? { comparison: 'at_most' as const, value: Number(costAtMost[1]) }
    : costAtLeast ? { comparison: 'at_least' as const, value: Number(costAtLeast[1]) } : undefined;
  const rested = /สภาพนอน|สภาพ\s*นอน/.test(source) ? true : /สภาพตื่น|สภาพ\s*ตื่น/.test(source) ? false : undefined;
  const colorMatch = source.match(/สี\s*(แดง|ฟ้า|เขียว|ม่วง|ไร้สี)/u)?.[1];
  const controller = /ฝ่ายตรงข้าม|ฝั่งตรงข้าม|ของอีกฝ่าย|ฝ่ายอื่น/.test(source) ? 'opponent' : /ฝ่ายเรา|ของเรา|เรา/.test(source) ? 'self' : 'either';
  if (!cardTypes.length && !zones.length && !quoted && !exact && !symbol && !cost && rested === undefined && controller === 'either' && !keywords.length && !colorMatch) return undefined;
  return {
    controller, cardTypes, zones,
    ...(quoted ? { name: createNameReference(quoted[1], true) } : exact ? { name: createNameReference(exact[1].trim(), false) } : {}),
    ...(symbol ? { symbol: symbol[1].trim() } : {}),
    ...(cost ? { cost } : {}),
    ...(rested !== undefined ? { rested } : {}),
    ...(keywords.length ? { keywords } : {}),
    ...(colorMatch ? { colors: [colorMatch] } : {})
  };
}

function parseEquipRestriction(source: string): CardTextEquipRestriction | undefined {
  const cleanSource = source.replace(/""/g, '"');
  const phrase = cleanSource.match(/สวมใส่ได้\s*(?:เฉพาะ|แค่)\s+([\s\S]{1,180})/i)?.[1];
  if (!phrase) return undefined;
  const restriction = phrase.split(/เท่านั้น|(?=Avatar\s+ที่สวมใส่การ์ดใบนี้)/u, 1)[0].trim();
  const textBox = restriction.match(/Avatar\s+ที่มี\s*["“]([^"”]+)["”]\s*อยู่ใน\s*Text Box/i)?.[1]?.trim();
  const symbol = restriction.match(/(?:\{\s*symbol\s+([^}]+)\}|\bSymbol\s+([\p{L}\p{N}ก-๙_-]+))/iu);
  const color = restriction.match(/สี\s*(แดง|ฟ้า|เขียว|ม่วง|ไร้สี)/u)?.[1];
  const quotedName = textBox ? undefined : restriction.match(/["“]([^"”]+)["”]/)?.[1]?.trim();
  const plainName = restriction.replace(/^Avatar\s*/i, '').replace(/\{\s*symbol\s+[^}]+\}|\bSymbol\s+[\p{L}\p{N}ก-๙_-]+/giu, '')
    .replace(/สี\s*(?:แดง|ฟ้า|เขียว|ม่วง|ไร้สี)|ที่เป็น|อยู่ใน Text Box/gu, '')
    .replace(/["“][^"”]+["”]/gu, '').trim();
  const name = quotedName ?? (plainName && plainName !== 'ที่มี' ? plainName : undefined);
  const matching = quotedName ? createNameReference(quotedName, true) : name ? createNameReference(name, false) : undefined;
  if (textBox && !symbol && !color && !name) return { kind: 'TEXT_BOX', phrase: textBox };
  if (symbol && !color && !name && !textBox) return { kind: 'SYMBOL', symbol: (symbol[1] ?? symbol[2]).trim() };
  if (matching && !symbol && !color && !textBox) return { kind: 'NAME', name: matching };
  if (!symbol && !color && !textBox && !matching && !/Avatar/u.test(restriction)) return undefined;
  return { kind: 'RULES', ...(matching ? { name: matching } : {}), ...(symbol ? { symbol: (symbol[1] ?? symbol[2]).trim() } : {}), ...(color ? { color } : {}), ...(textBox ? { textBox } : {}) };
}

export function parseContinuousPowerEffects(source: string): ContinuousPowerEffect[] {
  const normalized = source.trim();
  if (/^-\s*\d+\s*ชื่อ(?=\s|$)/.test(normalized) ||
    /ได้รับความสามารถเพิ่มตามจำนวน\s*Avatar\s*["“]แบงค์["”]/.test(normalized) ||
    /^\d+\s*ใบ(?:\s*ขึ้นไป)?(?:\s*:|\s+Avatar\s*["“]มะม่วง["”])/.test(normalized) ||
    /ความสามารถ\s*ของการ์ดใบนี้จะเพิ่มขึ้นตามจำนวน\s*ต้นมะม่วง/.test(normalized) ||
    /POWER\s*\+1\s*ตามจำนวน\s*ต้นมะม่วง\s*บน\s*Magic Zone\s*เรา/.test(normalized)) {
    return [];
  }
  // RM01-014 / BT05-015 กาเวน อัศวินโต๊ะกลมแห่งแสงอาทิตย์: +2 POWER strictly during opponent's turn.
  if (/^ต่อเนื่อง\s+POWER\s*\+\s*2\s+ในเทิร์นฝ่ายตรงข้าม$/u.test(normalized)) {
    return [{
      layer: 1,
      powerMod: 2,
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetSelf: true,
      onlyDuringTurn: 'opponent'
    }];
  }
  // BT05-004 ทริสทัน อัศวินโต๊ะกลมแห่งความแม่นยำ: gains สามัคคี while another "อัศวินโต๊ะกลม" is on own Avatar Zone.
  if (/^ต่อเนื่อง\s+ถ้าใน\s+Avatar\s+Zone\s+ฝ่ายเรามี\s*["“]อัศวินโต๊ะกลม["”]\s*ใบอื่น\s+Avatar\s+ใบนี้\s+ได้รับ\s+สามัคคี$/u.test(normalized)) {
    return [{
      layer: 1,
      powerMod: 0,
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetSelf: true,
      requiresOtherAllyNamed: 'อัศวินโต๊ะกลม',
      grantKeyword: 'สามัคคี'
    }];
  }
  // "แอสการ์ดคือสถานที่ไม่ใช่ผู้คน" (BT02-060 / PRMO-155 / KD01-020): a static
  // continuous ability that changes the Symbol of every Avatar on every Avatar
  // Zone. Rule Book 3.2 p.17 Ex.1 resolves it as a Layer 2 effect that overrides
  // Layer 1 equipment Symbol changes; the printed Symbol is never mutated.
  const allAvatarsSymbol = normalized.match(/เปลี่ยน\s*Symbol\s+ของ\s+Avatar\s+ทุกใบ[\s\S]*?เป็น\s*(?:Symbol\s*)?\{?\s*(?:Symbol\s*)?([^{}]+?)\s*\}?\s*$/u);
  if (allAvatarsSymbol) {
    const symbol = allAvatarsSymbol[1].trim();
    if (symbol) return [{ layer: 2, powerMod: 0, symbolMod: symbol, targetCardType: 'Avatar', targetController: 'ANY' }];
  }
  if (normalized === 'Avatar เผ่าแมลง สัตว์ รัททาทุย และมนุษย์ POWER +1') return [{
    layer: 2, powerMod: 1, targetCardType: 'Avatar', targetController: 'ANY',
    targetSymbols: ['แมลง', 'สัตว์', 'รัททาทุย', 'มนุษย์']
  }];
  if (normalized === 'Avatar "นาค" ที่เป็น Symbol สัตว์มหัศจรรย์ POWER +1') return [{
    layer: 2, powerMod: 1, targetCardType: 'Avatar', targetController: 'ANY',
    targetSymbols: ['สัตว์มหัศจรรย์'], targetNameIncludes: 'นาค'
  }];
  // BT08-010 เซอร์นัท ดาบแห่งแสงอรุณ: เลอติ๊ก/เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา +2 POWER on our Avatar Zone.
  if (/Avatar\s+เลอ(?:ร์)?ติ๊ก\s+เด็กไม่ชอบแดรคคูลา\s+ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*POWER\s*\+\s*2/.test(normalized)) {
    return [{
      layer: 2, powerMod: 2, targetCardType: 'Avatar', targetController: 'SOURCE_CONTROLLER',
      targetExactNames: ['เลอติ๊ก เด็กไม่ชอบแดรคคูลา', 'เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา']
    }];
  }
  // BT11-003 เซอร์นัท ผู้นำแห่งอัศวินตลิ่งชัน: POWER +1 per attached card on this Avatar.
  if (/POWER\s*\+\s*1\s*ตามจำนวนการ์ดที่สวมใส่อยู่/.test(normalized)) {
    return [{
      layer: 1, powerMod: 0, perAttachedCountPower: 1, targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER', targetSelf: true
    }];
  }
  // BT11-033 เลอร์ติ๊ก สหายอัศวินตลิ่งชัน: treated as เลอร์ติ๊ก/เลอติ๊ก เด็กไม่ชอบแดรคคูลา while on Avatar Zone.
  if (/ตราบเท่าที่การ์ดใบนี้อยู่บน\s*Avatar Zone\s*จะถือว่ามีชื่อว่า\s*เลอร์ติ๊ก\s+เด็กไม่ชอบแดรคคูลา\s*ด้วย/.test(normalized)) {
    return [{
      layer: 1, powerMod: 0, targetCardType: 'Avatar', targetController: 'SOURCE_CONTROLLER',
      targetSelf: true, additionalNames: ['เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา', 'เลอติ๊ก เด็กไม่ชอบแดรคคูลา']
    }];
  }
  // BT11-073 รูปประจำบ้าน: "ต่อเนื่อง Avatar เราจะไม่ถูกเปลี่ยนการควบคุม"
  if (/^ต่อเนื่อง\s+Avatar\s+เราจะไม่ถูกเปลี่ยนการควบคุม$/.test(normalized)) {
    return [{
      layer: 2, powerMod: 0, targetCardType: 'Avatar', targetController: 'SOURCE_CONTROLLER',
      grantControlChangeImmune: true
    }];
  }
  // BT12-075 โต๊ะกลมของเหล่าอัศวิน: 4+ "อัศวินโต๊ะกลม" or "เมอลิน" -> own Avatars POWER +1 & control-change immune.
  const roundTable = normalized.match(/ตราบเท่าที่\s*Avatar Zone\s*เรา\s*มี\s*["“]([^"”]+)["”]\s*หรือ\s*["“]([^"”]+)["”]\s*(\d+)\s*ใบ\s*ขึ้นไป[\s\S]*?POWER\s*\+\s*(\d+)/);
  if (roundTable) {
    return [{
      layer: 2,
      powerMod: Number(roundTable[4]),
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      requiresMinMatchingAvatars: { names: [roundTable[1].trim(), roundTable[2].trim()], count: Number(roundTable[3]) },
      grantControlChangeImmune: /ไม่ถูกเปลี่ยนการควบคุม/.test(normalized)
    }];
  }
  // SD02-020 ("สมชาย ห้องเช่าถูกๆ"): attack-only POWER +2 applied in combatKeywords.ts declareAttack until END_OF_BATTLE, NOT a static board aura.
  if (/POWER\s*\+\s*2\s*ให้\s*Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*ที่สั่งโจมตี/.test(normalized)) {
    return [];
  }
  // BT12-020 ("ฮอล นักบวช"): triggered +2 POWER until End of Turn on attack or สามัคคี (handled in combatKeywords.ts), NOT a passive board aura.
  if (/อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+หรือ\s+ใช้ความสามารถ\s+สามัคคี\s+และบน\s+Avatar\s+Zone\s+เรามี\s*["“]กุ่ย["”]\s*หรือ\s*["“]นาย["”]\s*:\s*Avatar\s+ใบนี้\s+POWER\s*\+\s*2\s+จนจบเทิร์น/u.test(normalized)) {
    return [];
  }
  // BT12-038 ("กุ่ย พาลาดิน"): dual conditional self-auras using delimited partner matching ("ฮอล" -> โล่มนุษย์, "นาย" -> POWER +2).
  if (/^ต่อเนื่อง\s+ถ้าบน\s+Avatar\s+Zone\s+เรามี\s*["“]ฮอล["”]\s+Avatar\s+ใบนี้ได้รับ\s+โล่มนุษย์$/u.test(normalized)) {
    return [{
      layer: 1,
      powerMod: 0,
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetSelf: true,
      grantKeyword: 'โล่มนุษย์',
      requiresAllyDelimitedName: 'ฮอล'
    }];
  }
  if (/^ต่อเนื่อง\s+ถ้าบน\s+Avatar\s+Zone\s+เรามี\s*["“]นาย["”]\s+Avatar\s+ใบนี้ได้รับ\s+POWER\s*\+\s*2$/u.test(normalized)) {
    return [{
      layer: 1,
      powerMod: 2,
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetSelf: true,
      requiresAllyDelimitedName: 'นาย'
    }];
  }
  // CC02-026 / BT02-014 UR & SCR ("ซันนี่"): Layer 2 POWER +1 to all own Avatars matching delimited "กุ่ย", "ฮอล", or "นาย".
  if (/^(?:ต่อเนื่อง\s+Avatar\s*["“]กุ่ย["”]\s*["“]ฮอล["”]\s*["“]นาย["”]\s*บน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+POWER\s*\+\s*1|ตราบเท่า\s+ตราบเท่าที่\s+Avatar\s+ใบนี้อยู่บน\s+Avatar\s+Zone\s+เพิ่ม\s+POWER\s+1\s+ให้กับ\s+Avatar\s*["“]กุ่ย["”]\s*["“]ฮอล["”]\s*["“]นาย["”]\s*ทุกใบบน\s+Avatar\s+Zone\s+ฝ่ายเรา)$/u.test(normalized)) {
    return [{
      layer: 2,
      powerMod: 1,
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetDelimitedNames: ['กุ่ย', 'ฮอล', 'นาย']
    }];
  }
  // CC01-014 ("วูตาตู"): attached-only Symbol ผี + POWER +3 applied authoritatively in continuousEffects.ts legacyAuras (must NOT buff itself on field or double-count +3).
  if (/Avatar\s+ใบที่สวมใส่การ์ดใบนี้\s+จะถูกเปลี่ยน\s+Symbol\s+เป็น\s*\{\s*Symbol\s+ผี\s*\}\s*POWER\s*ของ\s*Avatar\s*ที่สวมใส่\s*POWER\s*\+\s*3/i.test(normalized)) {
    return [];
  }
  // SD07-019 ("เมืองลกเอี๋ยง"): if own Avatar Zone has Avatars of >= 4 distinct colors (excluding ไร้สี), all own Avatars get POWER +2.
  const distinctColorsLand = normalized.match(/^หากบน\s+Avatar\s+Zone\s+ฝ่ายเรามี\s+Avatar\s+(\d+)\s*สี\s*ขึ้นไป\s+Avatar\s+ทุกใบบน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+POWER\s*\+\s*(\d+)$/u);
  if (distinctColorsLand) {
    return [{
      layer: 2,
      powerMod: Number(distinctColorsLand[2]),
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      requiresDistinctColorsOnField: Number(distinctColorsLand[1])
    }];
  }
  // BT08-069 บัลลังก์โอดิน: "แต่ถ้าเป็น \"โอดิน\" POWER +3 แทน" (adds +2 on top of the +1 aura during own Battle Phase).
  const odinOverride = normalized.match(/^แต่ถ้าเป็น\s*["“]([^"”]+)["”]\s*POWER\s*\+\s*(\d+)\s*แทน$/);
  if (odinOverride) {
    return [{
      layer: 2,
      powerMod: Math.max(0, Number(odinOverride[2]) - 1),
      targetCardType: 'Avatar',
      targetController: 'SOURCE_CONTROLLER',
      targetNameIncludes: odinOverride[1].trim(),
      onlyDuringOwnBattlePhase: true
    }];
  }

  // Common Construct/Avatar continuous target filters extracted once and shared across aura types.
  const onlyDuringOwnBattlePhase = /ใน(?:ช่วง)?\s*Battle Phase\s*(?:ฝ่ายเรา|ของเรา|เรา)/i.test(source);
  const targetColor = source.match(/สี(แดง|ฟ้า|เขียว|ม่วง|ไร้สี)/)?.[1];
  const targetTextIncludes = source.match(/ที่มี\s*["“]([^"”]+)["”]\s*อยู่ใน\s*Text Box/)?.[1]?.trim();
  const maxCostMatch = source.match(/Cost\s*(\d+)\s*(?:หรือน้อยกว่า|หรือต่ำกว่า|ลงมา)/i);
  const exactCostMatch = !maxCostMatch ? source.match(/Cost\s*(\d+)\b/i) : null;
  const exactGemMatch = source.match(/Gem\s*(\d+)\b/i);
  const exactBasePowerMatch = source.match(/Gem\s*\d+\s*POWER\s*(\d+)\b/i);
  const allGrantedKeywords = [...new Set(
    [...source.matchAll(/(?:ได้รับ(?:ความสามารถ)?|และ)\s*["“]?(สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง)["”]?/g)]
      .map(m => m[1])
  )];
  const grantKeyword = allGrantedKeywords.length === 1 ? allGrantedKeywords[0] : undefined;
  const grantKeywords = allGrantedKeywords.length > 1 ? allGrantedKeywords : undefined;
  const grantControlChangeImmune = /ไม่ถูกเปลี่ยนการควบคุม/.test(source) && /Avatar/.test(source);
  const power = source.match(/POWER\s*([+-])\s*(\d+)\b/i);
  const powerModValue = power ? Number(power[2]) * (power[1] === '-' ? -1 : 1) : 0;

  // Keyword grants ("ได้รับ สามัคคี"), additional-Symbol statements ("นับเป็น
  // Avatar {symbol X} ด้วย") and count-driven POWER auras ("เพิ่ม POWER ตามจำนวน …")
  // are continuous board effects the aura engine recomputes live.
  const symbolAddMatch = source.match(/นับเป็น\s*Avatar\s*\{\s*[Ss]ymbol\s+([^}]+)\}\s*ด้วย/);
  const perFaceUpLife = source.match(/(?:เพ[ิื]่ม\s*POWER|POWER\s*จะ?เพ[ิื]่ม(?:ขึ้น)?)\s*ตามจำนวน\s*LIFE Card\s*(?:ฝ่ายเรา|ฝ่ายตรงข้าม|ของทั้ง\s*2\s*ฝ่าย|ของทั้งสองฝ่าย)\s*ที่(?:ถูก)?หงายอยู่\s*ใบละ\s*(\d+)/);
  const perSymbolCount = source.match(/เพ[ิื]่ม\s*POWER\s+ตามจำนวน\s*Avatar\s*\{\s*[Ss]ymbol\s+([^}]+)\}\s*บน Avatar Zone\s*ใบละ\s*(\d+)/);
  const perFieldNamedCount = source.match(/จะ?เพิ่ม(?:ขึ้น)?ตามจำนวน\s*Avatar\s*["“]([^"”]+)["”]\s*ในสนามฝ่ายเรา\s*ใบละ\s*(\d+)/);
  // "ตราบเท่าที่ Avatar Zone ฝ่ายเรามี \"พี่หน่วง\"" gates the aura on a named ally.
  const requiresAllyNamed = source.match(/ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*["“]([^"”]+)["”]/)?.[1]?.trim();

  const commonFilters = {
    ...(onlyDuringOwnBattlePhase ? { onlyDuringOwnBattlePhase: true } : {}),
    ...(targetColor ? { targetColor } : {}),
    ...(targetTextIncludes ? { targetTextIncludes } : {}),
    ...(exactCostMatch ? { targetExactCost: Number(exactCostMatch[1]) } : {}),
    ...(maxCostMatch ? { targetMaxCost: Number(maxCostMatch[1]) } : {}),
    ...(exactGemMatch ? { targetExactGem: Number(exactGemMatch[1]) } : {}),
    ...(exactBasePowerMatch ? { targetExactBasePower: Number(exactBasePowerMatch[1]) } : {}),
    ...(grantControlChangeImmune ? { grantControlChangeImmune: true } : {})
  };

  if (allGrantedKeywords.length > 0 || symbolAddMatch || perFaceUpLife || perSymbolCount || perFieldNamedCount) {
    // BT08-059 / RM01-057 ("ถ้า Avatar ที่สวมใส่การ์ดใบนี้คือ "มอเดรด" จะได้รับ เตะไข่") is enforced conditionally in continuousEffects.ts.
    if (/^ถ้า\s+Avatar\s+ที่สวมใส่การ์ดใบนี้คือ\s*["“]มอเดรด["”]\s*จะได้รับ\s+เตะไข่$/u.test(source.trim())) return [];
    if (!/Avatar|การ์ดใบนี้/.test(source)) return [];
    const targetSelf = /(?:Avatar|การ์ด)\s*(?:ใบนี้|ตัวนี้)/.test(source) && !/Avatar\s*(?:ที่มี|ทุกใบ|["“])/.test(source);
    const namedTarget = targetSelf ? undefined : source.match(/Avatar\s+(?:ชื่อ\s*)?["“]([^"”]+)["”]/)?.[1]?.trim();
    const targetController = targetSelf ? 'SOURCE_CONTROLLER'
      : /ฝ่ายตรงข้าม|ของอีกฝ่าย/.test(source) ? 'OPPONENT'
        : /ฝ่ายเรา|ของเรา|เรา/.test(source) ? 'SOURCE_CONTROLLER' : 'ANY';
    const targetSymbols = [...source.matchAll(/\{\s*[Ss]ymbol\s+([^}]+)\}/g)].map(match => match[1].trim()).filter(Boolean);
    return [{
      layer: targetSelf ? 1 : 2,
      powerMod: powerModValue,
      targetCardType: 'Avatar',
      targetController,
      ...commonFilters,
      ...(targetSelf ? { targetSelf: true } : {}),
      ...(namedTarget ? { targetNameIncludes: namedTarget } : {}),
      ...(grantKeyword ? { grantKeyword } : {}),
      ...(grantKeywords ? { grantKeywords } : {}),
      ...(symbolAddMatch ? { symbolAdd: symbolAddMatch[1].trim() } : {}),
      ...(perFaceUpLife ? {
        perFaceUpLifePower: Number(perFaceUpLife[1]),
        ...(/(?:ทั้ง\s*2\s*ฝ่าย|ทั้งสองฝ่าย)/.test(source)
          ? { perFaceUpLifeScope: 'both' as const }
          : /ฝ่ายตรงข้าม/.test(source)
            ? { perFaceUpLifeScope: 'opponent' as const }
            : {})
      } : {}),
      ...(perSymbolCount ? { perSymbolCountPower: { symbol: perSymbolCount[1].trim(), amount: Number(perSymbolCount[2]) } } : {}),
      ...(perFieldNamedCount ? { perFieldNamedCountPower: { name: perFieldNamedCount[1].trim(), amount: Number(perFieldNamedCount[2]) } } : {}),
      ...(targetSymbols.length > 1 ? { targetSymbols: [...new Set(targetSymbols)] }
        : targetSymbols.length === 1 ? { targetSymbol: targetSymbols[0] } : {}),
      ...(requiresAllyNamed ? { requiresAllyNamed } : {})
    }];
  }
  const symbol = source.match(/เปลี่ยน\s*Symbol(?:\s+ของ\s+Avatar\s+[^\s,]+)?\s*(?:เป็น)?\s*([^,;]+?)(?:\s+(?:ให้|ทุกใบ|ทั้งหมด)|$)/i)?.[1]?.trim();
  if ((!power && !symbol) || !/Avatar/.test(source)) return [];
  const targetSymbols = [...source.matchAll(/\{\s*[Ss]ymbol\s+([^}]+)\}/g)].map(match => match[1].trim()).filter(Boolean);
  const modifiesOtherAvatars = /POWER\s*[+-]\s*\d+\s+ให้\s+Avatar/.test(source);
  const selfSymbolChange = /Avatar\s+(?:ใบนี้|ตัวนี้)[^:]*?เปลี่ยน\s*Symbol/.test(source);
  const targetSelf = (/Avatar\s+(?:ใบนี้|ตัวนี้)[^:]*?POWER\s*[+-]\s*\d+/.test(source) || selfSymbolChange) &&
    !modifiesOtherAvatars && !/ทุกใบ|ทั้งหมด/.test(source);
  const namedTarget = targetSelf ? undefined : source.match(/Avatar\s+(?:ชื่อ\s*)?["“]([^"”]+)["”]/)?.[1]?.trim();
  const targetController = selfSymbolChange ? 'ANY' : targetSelf ? 'SOURCE_CONTROLLER'
    : /ฝ่ายตรงข้าม|ของอีกฝ่าย/.test(source) ? 'OPPONENT'
      : /ฝ่ายเรา|ของเรา|เรา/.test(source) ? 'SOURCE_CONTROLLER' : 'ANY';
  return [{
    layer: targetSelf ? 1 : 2,
    powerMod: powerModValue,
    ...(symbol ? { symbolMod: symbol } : {}),
    targetCardType: 'Avatar', targetController,
    ...commonFilters,
    ...(targetSymbols.length > 1 ? { targetSymbols: [...new Set(targetSymbols)] } : targetSymbols.length === 1 ? { targetSymbol: targetSymbols[0] } : {}),
    ...(namedTarget ? { targetNameIncludes: namedTarget } : {}),
    ...(targetSelf ? { targetSelf: true } : {}),
    ...(requiresAllyNamed ? { requiresAllyNamed } : {})
  }];
}

/** True when a continuous clause gates its aura on a named ally ("ตราบเท่าที่ Avatar Zone ฝ่ายเรามี \"X\""). */
export function hasAllyNamedAuraCondition(source: string): boolean {
  return /ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*["“]/.test(source);
}

function parseTiming(source: string): CardTextTiming {
  if (/^\s*เทิร์นละครั้ง\s+สั่งใช้/.test(source)) {
    return { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' };
  }
  if (/^\s*สั่งใช้\s+(?:จากมือ|จาก\s*Magic Zone)/.test(source)) {
    return { mode: 'ACTIVATED' };
  }
  const event = EVENT_HEADERS.find(([pattern]) => pattern.test(source))?.[1] ??
    (source === 'จุติ เลือก Avatar {symbol ยักษ์} ที่ POWER ไม่เกิน 3 ในนรกฝ่ายเรา 1 ใบ : อัญเชิญ Avatar ใบนั้นลงบน Avatar Zone ฝ่ายเรา' ? 'AVATAR_SUMMONED' : undefined);
  const eventHeader = source.split(':', 1)[0];
  const actorRelation = event && /ฝ่ายตรงข้าม|อีกฝ่าย/.test(eventHeader) ? 'OPPONENT'
    : event === 'PHASE_STARTED' || event === 'TURN_ENDED' ? 'SELF' : undefined;
  const hasCardSubject = ['AVATAR_SUMMONED', 'AVATAR_DESTROYED', 'AVATAR_DESTROYED_IN_BATTLE', 'ATTACK_DECLARED', 'BATTLE_STARTED', 'LIFE_REVEALED', 'MAGIC_PLAYED', 'DUO_ENTERED'].includes(event ?? '');
  const eventSubject = event === 'DUO_ENTERED' || (event === 'AVATAR_SUMMONED' && /^\s*จุติ(?:\s|:|$)/.test(eventHeader))
    ? 'SOURCE'
    : (hasCardSubject && /(?:Avatar|การ์ด)\s*(?:ตัวนี้|ใบนี้)/.test(eventHeader) ? 'SOURCE' : undefined);
  const phase = /Draw Phase/i.test(source) ? 'DRAW'
    : (/End Phase/i.test(source) && !/จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี/.test(source)) ? 'END'
      : /Main Phase/i.test(source) ? 'MAIN' : undefined;
  const frequency = /เทิร์นละครั้ง/.test(source) ? 'ONCE_PER_TURN' : undefined;
  const hasActivatedKeyword = /สั่งใช้/.test(source) && !/เมื่อมีการสั่งใช้/.test(source) && !/(?:ไม่สามารถ|ห้าม)สั่งใช้/.test(source);
  const mode = /ต่อเนื่อง/.test(source) ? 'CONTINUOUS' : hasActivatedKeyword ? 'ACTIVATED' : /อัตโนมัติ/.test(source) ? 'AUTOMATIC' : undefined;
  const requiresExactGemPaid = event === 'AVATAR_SUMMONED' && /^\s*พอดี(?:\s|:)/u.test(source);
  return {
    ...(frequency ? { frequency } : {}), ...(mode ? { mode } : {}), ...(event ? { event } : {}),
    ...(actorRelation ? { actorRelation } : {}), ...(eventSubject ? { eventSubject } : {}),
    ...(phase ? { phase } : {}), ...(requiresExactGemPaid ? { requiresExactGemPaid: true } : {})
  };
}

function parseCost(source: string): CardTextCost | undefined {
  // Restriction text after "แล้วเลือก/แล้วนำ/แล้วหยิบ" describes the effect's target,
  // not the cost payment; the cost selector must not absorb it (e.g. Asgard's
  // "ทิ้งการ์ด 1 ใบ แล้วเลือก Avatar …" discards any card, not an Avatar).
  // Also slice from the matched cost verb so preceding gate conditions
  // (e.g. "ถ้าใน Construct Zone ฝ่ายเรามี \"ยานรายการ เถียงทันหน่วง\" ทิ้งการ์ดบนมือ 1 ใบ")
  // never bleed into the cost selector.
  const costScope = source.split(/\s+แล้ว(?:เลือก|นำ|หยิบ)\s+/)[0];
  let match = costScope.match(/ทิ้ง(?:การ์ด|Avatar|Construct|Magic)?[^:]{0,100}?(\d+)\s*ใบ/);
  if (match) return { kind: 'discard_from_hand', count: Number(match[1]), selector: parseSelector(costScope.slice(match.index ?? 0)) };
  match = costScope.match(/เซ่นไหว้[^:]{0,100}?(\d+)\s*ใบ/);
  if (match) return { kind: 'sacrifice_avatar', count: Number(match[1]), selector: parseSelector(costScope.slice(match.index ?? 0)) };
  match = costScope.match(/ธรณีสูบ[^\d]*(\d+)\s*ใบ/);
  if (match) return { kind: 'mill', count: Number(match[1]) };
  match = costScope.match(/เนรเทศ[^\d]*(\d+)\s*ใบ/);
  if (match) return { kind: 'banish', count: Number(match[1]), selector: parseSelector(costScope.slice(match.index ?? 0)) };
  match = costScope.match(/(หงาย|คว่ำ)\s*LIFE Card\s*(\d+)\s*ใบ/);
  if (match) return { kind: 'flip_life', face: match[1] === 'หงาย' ? 'up' : 'down', count: Number(match[2]) };
  return undefined;
}

function parseConditionAtom(source: string): CardTextCondition | undefined {
  const controller: CardTextCondition['controller'] = /ฝ่ายตรงข้าม|ของอีกฝ่าย|นรกอีกฝ่าย/.test(source) ? 'opponent' : 'self';
  if (/สถานะ\s*สาหัส/.test(source) && !/ไม่อยู่|ไม่ได้อยู่/.test(source)) return { kind: 'critical', controller };

  const hell = source.match(/(?:ในนรก|นรก)(?:ฝ่ายเรา|ของเรา|เรา|ฝ่ายตรงข้าม|ของอีกฝ่าย)?[\s\S]*?(Avatar|Construct|Magic)?\s*(?:ชื่อ\s*)?["“]([^"”]+)["”]\s*(\d+)\s*ใบ\s*(?:หรือมากกว่า|ขึ้นไป)/);
  if (hell) return {
    kind: 'hell_count', controller, minimum: Number(hell[3]),
    ...(hell[1] ? { cardType: hell[1] } : {}), nameIncludes: hell[2], matching: 'DELIMITED_WORD_SEQUENCE'
  };
  const anyHellCount = source.match(/(?:ในนรก|นรก)(?:ฝ่ายเรา|ของเรา|เรา|ฝ่ายตรงข้าม|ของอีกฝ่าย)?[\s\S]*?(\d+)\s*ใบ\s*(?:หรือมากกว่า|ขึ้นไป)/);
  if (anyHellCount) return { kind: 'hell_count', controller, minimum: Number(anyHellCount[1]) };

  const resourceCount = source.match(/(?:Avatar Zone|บนสนาม)[^:]{0,60}?(?:มี|เหลือ)\s*(?:Avatar\s*)?(\d+)\s*ใบ(?:\s*(หรือมากกว่า|ขึ้นไป|หรือต่ำกว่า|หรือน้อยกว่า))?/u)
    ?? source.match(/(?:บนมือ|ในมือ)[^:]{0,60}?(?:มี|เหลือ)\s*(\d+)\s*(?:ใบ|การ์ด)(?:\s*(หรือมากกว่า|ขึ้นไป|หรือต่ำกว่า|หรือน้อยกว่า))?/u)
    ?? source.match(/(?:LIFE Card|LIFE)[^:]{0,60}?(?:มี|เหลือ)\s*(\d+)\s*ใบ(?:\s*(หรือมากกว่า|ขึ้นไป|หรือต่ำกว่า|หรือน้อยกว่า))?/u);
  if (resourceCount) {
    const beforeCount = source.slice(0, resourceCount.index);
    const zone = /LIFE/i.test(resourceCount[0]) || /LIFE/i.test(beforeCount) ? 'lifeDeck'
      : /บนมือ|ในมือ/.test(resourceCount[0]) || /บนมือ|ในมือ/.test(beforeCount) ? 'hand' : 'avatarZone';
    const isNegated = /(?:ไม่มี|ไม่เหลือ)/.test(beforeCount.slice(-20));
    const comparison = /หรือต่ำกว่า|หรือน้อยกว่า/.test(resourceCount[2] ?? '') || isNegated ? 'at_most' : 'at_least';
    const value = isNegated ? 0 : Number(resourceCount[1]);
    if (Number.isSafeInteger(value) && value >= 0) return { kind: 'zone_count', controller, zone, comparison, value };
  }
  const boardCondition = /Avatar Zone|บนสนาม/.test(source);
  const symbol = source.match(/\{\s*[Ss]ymbol\s+([^}]+)\}/)?.[1]?.trim();
  if (boardCondition && symbol && /Avatar/.test(source)) return { kind: 'avatar_symbol', controller, symbol };
  const quotedName = source.match(/Avatar\s+(?:ชื่อ\s*)?["“]([^"”]+)["”]/)?.[1]?.trim();
  if (boardCondition && quotedName) return { kind: 'avatar_name', controller, name: createNameReference(quotedName, true) };
  return undefined;
}

function parseConditionPrefix(source: string): CardTextCondition[] {
  const match = source.match(/^(?:ถ้า|หาก)\s*([\s\S]+?)\s*:\s*[\s\S]+$/);
  if (!match) return [];
  const atoms = match[1].split(/\s+และ\s+/).map(value => value.trim()).filter(Boolean);
  const conditions = atoms.map(parseConditionAtom);
  return conditions.every((condition): condition is CardTextCondition => condition !== undefined) ? conditions : [];
}

function parseClause(source: string, fullCardText = ''): ParsedCardTextClause {
  if (FLAVOR_VANILLA_TEXTS.has(source)) {
    return {
      source,
      effectText: source,
      costEffectSeparator: null,
      keywords: [],
      keywordSpecs: [],
      timing: {},
      conditions: [],
      recognizedInherentRule: true,
      quotedReferences: [],
      exactNameReferences: [],
      effects: [],
      unresolved: []
    };
  }
  const exactHellJuti = source === 'จุติ เลือก Avatar {symbol ยักษ์} ที่ POWER ไม่เกิน 3 ในนรกฝ่ายเรา 1 ใบ : อัญเชิญ Avatar ใบนั้นลงบน Avatar Zone ฝ่ายเรา';
  const exactEndPhaseBuff = source === 'เลือก Avatar บนสนามเรา 1 ใบ POWER +4 และจะถูกทำลายในตอน End Phase';
  let split: ReturnType<typeof splitCostEffect> = exactHellJuti
    ? { effectText: 'อัญเชิญ Avatar ใบนั้นลงบน Avatar Zone ฝ่ายเรา', separator: null }
    : splitCostEffect(source);
  // "หากนำจาก Deck ให้สับ Deck" is an instruction inside the search effect, not a
  // gate condition; stripping it keeps the condition AST free of false positives.
  if (/หากนำจาก Deck\s*ให้สับ Deck/.test(split.effectText)) {
    split = { ...split, effectText: split.effectText.replace(/หากนำจาก Deck\s*ให้สับ Deck\.?/, '').trim() };
  }
  const conditionalPrefix = /^(?:ถ้า|หาก)\s*[\s\S]+?\s*:\s*[\s\S]+$/.test(source);
  const conditions = parseConditionPrefix(source);
  // "เทิร์นละครั้ง สั่งใช้ ถ้าใน Construct Zone ฝ่ายเรามี "X" ทิ้ง… : …" states its
  // gate inside the cost sentence; capture it as a typed construct condition.
  const constructGate = split.costText?.match(/ถ้าใน Construct Zone ฝ่ายเรามี\s*"([^"]+)"/);
  if (constructGate) conditions.push({ kind: 'construct_name', controller: 'self', name: createNameReference(constructGate[1].trim(), true) });
  // Recognized inherent rules and composite # Rไรวะ mechanics
  const exactBt04001 = /^อัตโนมัติ\s+เมื่อ Avatar ใบนี้ต่อสู้กับ Avatar ของฝ่ายตรงข้าม\s*:\s*POWER ของ Avatar ที่ต่อสู้ด้วยจะถูกปรับเป็น POWER ตั้งต้น จนจบการต่อสู้นั้น$/.test(source);
  const exactBt04041 = source.match(/^นำการ์ดบนมือของทั้ง\s*2\s*ฝ่ายทั้งหมดกลับเข้า\s*Deck\s*แล้วสับ\s*จากนั้น\s*จั่วการ์ดจาก\s*Deck\s*คนละ\s*(\d+)\s*ใบ$/);
  const exactBt05065NoReact = /^เมื่อ Avatar ที่สวมใส่การ์ดใบนี้โจมตี\s+อีกฝ่ายจะไม่สามารถใช้งาน React Magic จนจบการต่อสู้นั้น$/.test(source);
  const exactBt05065Wake = /^เมื่อ Avatar ที่สวมใส่การ์ดใบนี้\s+โจมตีและทำลาย Avatar ฝ่ายตรงข้ามสำเร็จจากการต่อสู้\s*:\s*ถ้า Avatar Zone ของอีกฝ่ายมี Avatar อยู่\s+เปลี่ยนสภาพ Avatar ที่สวมใส่การ์ดใบนี้อยู่เป็นสภาพตื่น$/.test(source);
  const exactBt06014Capture = /^อัตโนมัติ\s+เมื่อการ์ดใบนี้\s+ทำลาย Avatar ฝ่ายตรงข้าม\s+จากการต่อสู้และส่งลงนรก/.test(source);
  const exactBt06014LastWords = /^คำสั่งเสีย\s*:\s*ฝ่ายตรงข้าม\s+เลือก Avatar\s+"ข้ารับใช้ของ มนุษย์ดาว R18"\s+ใน Magic Zone ฝ่ายเรา\s+1\s+ใบ\s+ส่งการ์ดใบที่เลือกลงนรกเจ้าของเดิม$/.test(source);
  const exactBt06016 = /^เทิร์นละครั้ง\s+สั่งใช้\s*:\s*เลือก Avatar\s+"ข้ารับใช้ของ มนุษย์ดาว R18"\s+1\s+ใบ\s+ใน Magic Zone ฝ่ายเรา\s+อัญเชิญ Avatar ใบนั้น\s+ลง Avatar Zone ฝ่ายเรา\s+ในช่วง End Phase นำ Avatar ใบนั้น\s+กลับมาไว้ที่ Magic Zone ฝ่ายเรา$/.test(source);
  const exactBt06066 = /^เทิร์นละครั้ง\s+สั่งใช้\s+ถ้าเราควบคุม Avatar\s+"มนุษย์ดาว R18"\s+ใน Avatar Zone\s*:\s*นำการ์ด Avatar 1 ใบ ใน นรกฝ่ายตรงข้าม ที่ Cost 5 หรือมากกว่า มาไว้ที่ Magic Zone ฝ่ายเรา/.test(source);
  const exactBt09018 = /^ลูกฮึด\s+คำสั่งเสีย\s+ในเกมนี้ เราจะสามารถอัญเชิญได้แค่ Avatar\s*\{\s*[Ss]ymbol\s+เอเลี่ยน\s*\}\s*สีฟ้า/.test(source);
  const exactBt09020Hand = /^สั่งใช้\s+จากมือ\s*:\s*ส่ง Avatar\s+"ข้ารับใช้ของ มนุษย์ดาว R18"\s+ได้สูงสุด\s*2\s*ใบ\s+จากสนามเรา\s+ลงนรก/.test(source);
  const exactBt09020Juti = /^จุติ\s*:\s*เลือก Avatar 1 ใบ\s+บน Avatar Zone ฝ่ายตรงข้าม\s+ที่มี POWER น้อยกว่า Avatar ใบนี้/.test(source);
  const exactBt09061 = /^เลือก Avatar ของเราที่ POWER ตั้งแต่ 8 ขึ้นไปและกำลังต่อสู้อยู่\s+ถ้า Avatar ของเราทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ได้สำเร็จ\s*:\s*หงาย LIFE Card ใบบนสุดของฝ่ายตรงข้าม 1 ใบ$/.test(source);
  const exactBt09062 = /^เมื่อเข้าสู่ Battle Phase\s*:\s*ในเทิร์นนี้ Avatar ทุกใบบนสนามของทั้ง 2 ฝ่ายจะ\s*สูญเสียความสามารถและความสามารถที่ได้รับมาทั้งหมดจนจบเทิร์น$/.test(source);
  const exactCc01059 = /^เทิร์นละครั้ง\s+(?:สามารถทิ้งการ์ดจากมือ|สั่งใช้\s+ทิ้งการ์ดจากมือ)\s*1\s*ใบ\s*:\s*เลือกการ์ด\s*Avatar\s*จากในนรก\s*1\s*ใบที่\s*Cost\s*ไม่เกิน\s*3\s*ขึ้นมือได้/.test(source);
  const exactCc02042Scout = /^สอดแนม\s*2\s*ใบ\s*:\s*เลือก\s+การ์ด\s+สีฟ้า\s+จากที่\s+สอดแนม\s+1\s*ใบ\s+ขึ้นมือ\s+ที่เหลือนำไปไว้ใต้\s*Deck$/.test(source);
  const exactCc02042Place = /^จากนั้นนำการ์ดใบนี้\s+วางไว้บน Magic Zone$/.test(source);
  const exactCc02042Wait = /^สามารถสั่งใช้ได้หลังจากการ์ดใบนี้ถูกวางไว้ใน Magic Zone แล้ว\s*1\s*เทิร์น$/.test(source);
  const exactCc02042Activate = /^สั่งใช้\s+จาก Magic Zone\s+ทำลายการ์ดใบนี้\s*:\s*อัญเชิญ Avatar สีฟ้า 1 ใบ จากมือทันที\s+โดยที่ Avatar ใบนั้นจะค่า Cost ลด 2$/.test(source);
  const exactKd01015Header = /^เลือกปฏิบัติ\s*:?$/.test(source);
  const exactKd01015Opt1 = /^1\)\s*นำ Avatar Cost 5 หรือต่ำกว่า จาก นรก ฝ่ายเรา\s+ขึ้นมือ 1 ใบ ยกเว้นการ์ด\s*\{only\}$/.test(source);
  const exactKd01015Opt2 = /^2\)\s*นำ Avatar ที่มี Cost 5 หรือต่ำกว่า จาก Deck ฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด\s+\{only\}(?:\s*1)?\s*แล้วสับ Deck$/.test(source);
  const exactKd01015Exec = /^ถ้า (?:Life|LIFE) Card ของเราถูกหงายตั้งแต่ 4 ใบขึ้นไปและหงายมากกว่าฝ่ายตรงข้าม ทำความสามารถ 1\) และ 2\)$/.test(source);
  const exactKd03017 = /^เมื่อฝ่ายตรงข้ามใช้ความสามารถของ Avatar บน Avatar Zone\s*:\s*Avatar ใบนั้นของฝ่ายตรงข้ามสูญเสียความสามารถทั้งหมด จนจบเทิร์น$/.test(source);
  const exactKd04020 = /^เมื่อ Avatar ฝ่ายเราต่อสู้ เลือก Modification Magic จากในนรกฝ่ายเรา 1 ใบ\s*:\s*นำการ์ดใบนั้นขึ้นมือ และ Avatar ที่ต่อสู้ด้วย POWER\s*-\s*1$/.test(source);
  const exactKd02022 = /^ใน Main Phase ถัดไป นำ Avatar 1 ใบจาก นรกฝ่ายเรา ที่มี GEM 3 หรือมากกว่า ขึ้นมือ$/.test(source);
  const exactKd02023 = /^ใน Main Phase ถัดไป สอดแนม 5 ใบ นำ Avatar 1 ใบ จากที่สอดแนม ขึ้นมือ นำการ์ดที่เหลือเรียงแล้วนำไปไว้ใต้ Deck$/.test(source);
  // นัท The emperor deck clauses
  const exactBt01040 = /^เมื่อ Avatar จะถูกทำลาย\s*:\s*Avatar ใบนั้นจะไม่ถูกทำลาย$/.test(source);
  const exactSirNatJuti = /^จุติ\s*:\s*นำ "ไอ้นัท" 1 ใบ จากนรกเรามาสวมใส่การ์ดใบนี้$/.test(source);
  const exactBt08010BattlePurple = /^อัตโนมัติ เมื่อ Avatar ใบนี้ ต่อสู้กับ Avatar สีม่วง\s*:\s*POWER \+3 จนจบการต่อสู้นั้น$/.test(source);
  const exactBt08010Cont = /^ต่อเนื่อง Avatar เลอ(?:ร์)?ติ๊ก เด็กไม่ชอบแดรคคูลา ทุกใบบน Avatar Zone ฝ่ายเรา POWER \+2 และ ถ้า Avatar ใบนี้สวมใส่ "ไอ้นัท" อยู่ จะได้รับ ความสามารถของการ์ด "ไอ้นัท" ที่สวมใส่อยู่ด้วย$/.test(source);
  const exactBt09026 = /^เทิร์นละครั้ง สั่งใช้\s*:\s*ฝ่ายตรงข้าม ธรณีสูบ 1 ใบ อัตโนมัติ ถ้า Avatar ใบนี้ถูก อัญเชิญมาด้วยความสามารถของ พี่โปจิ เจ้าลัทธิแห่หัว\s*:\s*การ์ดใบนี้จะถูกเปลี่ยนความสามารถเป็น/.test(source);
  const exactBt11002 = /^เทิร์นละครั้ง สั่งใช้\s*:\s*นำ Avatar "ไอ้นัท" 1 ใบ ที่ไม่ใช่ ไอ้นัท คนข้ามเวลา จากนรกเรา มาสวมใส่การ์ดใบนี้$/.test(source);
  const exactBt11003Negate = /^เทิร์นละครั้ง สั่งใช้ ในเทิร์นใครก็ได้ เมื่อฝ่ายตรงข้ามใช้ความสามารถการ์ด และ Avatar Zone เรา มีเพียง Avatar "อัศวินตลิ่งชัน" , "เซอร์นัท" หรือ "ไอ้นัท" เท่านั้น โดยการ เนรเทศ การ์ด 2 ใบ ที่การ์ดใบนี้สวมใส่อยู่\s*:\s*ยกเลิกความสามารถของการ์ดใบนั้น$/.test(source);
  const exactBt11003Cont = /^ต่อเนื่อง POWER \+1 ตามจำนวนการ์ดที่สวมใส่อยู่และ ถ้า Avatar ใบนี้ สวมใส่ "ไอ้นัท" อยู่ จะได้รับ ความสามารถของการ์ด "ไอ้นัท" ทั้งหมดที่สวมใส่อยู่ด้วย$/.test(source);
  const exactBt11018 = /^อัตโนมัติ เมื่อ Avatar ใบนี้โจมตี\s*:\s*POWER \+1 ตามจำนวน Avatar "ไอ้นัท" หรือ "เซอร์นัท" บนสนามเรา จนจบเทิร์น$/.test(source);
  const exactBt11019HellEquip = /^สั่งใช้ จากนรก\s*:\s*นำการ์ดใบนี้ ไปสวมใส่ให้ "ไอ้นัท" หรือ "เซอร์นัท" บน Avatar Zone เรา ความสามารถนี้\s*ถือเป็นการใช้ Modification Magic$/.test(source);
  const exactBt11019BattlePurple = /^อัตโนมัติ เมื่อ Avatar ที่ สวมใส่การ์ดใบนี้ต่อสู้\s*:\s*Avatar ที่ต่อสู้กับ Avatar ที่สวมใส่การ์ดใบนี้ จะถูกเปลี่ยนเป็น Avatar สีม่วง จนจบการต่อสู้นั้น$/.test(source);
  const exactBt11024 = /^สั่งใช้ จากบนมือ เมื่อเราถูกโจมตี LIFE Card Zone ขณะที่เราอยู่ในสถานะสาหัสโดยการพูดว่า "ขอเทิร์นนึง" และ เนรเทศ การ์ดใบนี้\s*:\s*ยกเลิกการโจมตีนั้น จากนั้น จบเทิร์นฝ่ายตรงข้ามทันที$/.test(source);
  const exactBt11033Scout = /^จุติ\s*:\s*สอดแนม 5 ใบ นำ Avatar "ไอ้นัท" , "เซอร์นัท" หรือ "อัศวินตลิ่งชัน" 1 ใบ จากที่สอดแนม ขึ้นมือ การ์ดที่เหลือนำกลับเข้า Deck แล้วสับ$/.test(source);
  const exactBt11033Name = /^ต่อเนื่อง ตราบเท่าที่การ์ดใบนี้อยู่บน Avatar Zone จะถือว่ามีชื่อว่า เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา ด้วย$/.test(source);
  const exactBt11057 = /^เลือก "ไอ้นัท" หรือ "เซอร์นัท" 1 ใบ บน Avatar Zone เรา\s*:\s*อัญเชิญ Avatar "อัศวินตลิ่งชัน" 1 ใบ จากนรกเรา ที่มี Cost เท่ากับ หรือ ต่ำกว่า Avatar ที่เลือก ลงบน Avatar Zone เรา จากนั้นถ้าบน สนามเรา มี "ชาช่า" หรือ "มีมมิ" จั่วการ์ด 1 ใบ$/.test(source);
  const exactBt11064NatGrant = /^หาก Avatar ที่สวมใส่ คือ "ไอ้นัท" ได้รับ \{red "สั่งใช้ เซ่นไหว้ Avatar ใบนี้ และทิ้ง การ์ดบนมือ 1 ใบ : อัญเชิญ จุติ "เซอร์นัท" 1 ใบ จาก Deck ลง Avatar Zone เรา จากนั้นสับ Deck"\}$/.test(source);
  const exactBt11064SirNatGrant = /^หาก Avatar ที่สวมใส่ คือ "เซอร์นัท" ได้รับ \{red "ต่อเนื่อง "อัศวินตลิ่งชัน" ใบอื่นทุกใบบน Avatar Zone เรา POWER \+1"\}$/.test(source);
  const exactCc02011Header = /^จุติ\s*:\s*เลือกปฏิบัติ$/.test(source);
  const exactCc02011Opt1 = /^1\)\s*อัญเชิญ จุติ Avatar ที่ไม่ใช่ \{only\} กี่ใบก็ได้ แต่ Cost ของทุกใบรวมกัน ไม่เกิน 8 จากนรกใครก็ได้ ลงบน Avatar Zone ฝ่ายเรา$/.test(source);
  const exactCc02011Opt2 = /^2\)\s*อัญเชิญ จุติ Avatar 1 ใบ จากนรกใครก็ได้ ลงบน Avatar Zone ฝ่ายเรา$/.test(source);
  const exactCc02011RuleText = /^#Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้$/.test(source);
  const exactPrmo129 = /^Avatar ที่สวมใส่การ์ดใบนี้จะไม่ถูกเปลี่ยนการควบคุม$/.test(source);
  const exactSd06014 = /^เมื่อ Avatar อีกฝ่ายประกาศโจมตี\s*:\s*Avatar ที่โจมตี POWER ลดลงตามจำนวนการ์ดบนสนามและบนมือ(?:ฝั่ง|ฝ่าย)เราใบละ 2$/.test(source);
  const exactBt02012 = /^จุติ\s*\(เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่ายCost\)\s*:\s*ทำลายการ์ด Land Magic 1 ใบบน Land Magic Zone หลังจากนั้นนำ Land Magic 1 ใบจาก Deck เรามาเล่นบน Land Magic Zone หลังจากนั้นสับ Deck$/.test(source);
  const exactBt07028 = /^เทิร์นละครั้ง สั่งใช้ หลังจากจบการต่อสู้ที่ Avatar ใบนี้โจมตี เซ่นไหว้ Avatar ใบอื่นบน Avatar Zone ฝ่ายเรา 1 ใบ\s*:\s*เปลี่ยนสภาพ Avatar ใบนี้เป็นสภาพตื่น$/.test(source);
  const exactKd02001Hand = /^สั่งใช้ จากมือ ถ้าในนรกฝ่ายเรา มี Avatar \{symbol นรก\} ที่ชื่อไม่ซ้ำกันตั้งแต่ 7 ชื่อขึ้นไป ทั้งการ์ดจากบนมือ 2 ใบ\s*:\s*อัญเชิญ Avatar ใบนี้ ลง Avatar Zone$/.test(source);
  const exactKd02001Wipe = /^เทิร์นละครั้ง สั่งใช้ ธรณีสูบ 5 ใบ\s*:\s*ทำลาย Avatar ทุกใบบนสนามของผู้เล่นทุกคน ยกเว้นการ์ดใบนี้$/.test(source);
  const exactKd02001Scout = /^อัตโนมัติ ถ้าการ์ดใบนี้ ถูก สอดแนม ด้วย ความสามารถของ "สุวรรณ"\s*:\s*สามารถนำการ์ดใบนี้ขึ้นมือได้$/.test(source);
  const exactKd02002 = /^เทิร์นละครั้ง สั่งใช้ ถ้าในนรกฝ่ายเรามี Avatar \{symbol นรก\} ที่ชื่อไม่ซ้ำกันตั้งแต่ 4 ใบขึ้นไป เนรเทศ การ์ดในนรกฝ่ายเรา 2 ใบ\s*:\s*เลือกการ์ด \{symbol นรก\} จาก ในนรก 1 ใบ และนำขึ้นมือ$/.test(source);
  const exactKd02003 = /^จุติ\s*:\s*เลือก Avatar "นายนิรยบาล" ในนรกเรา 1 ใบ อัญเชิญลง Avatar Zone ฝ่ายเรา$/.test(source);
  const exactKd02005 = /^จุติ ทิ้งการ์ดจากบนมือ 1 ใบ\s*:\s*ธรณีสูบ 3 ใบ จากนั้น อัญเชิญ Avatar ที่มี \{Symbol นรก\} ค่า Cost ไม่เกิน 4 จากในนรกเรา 1 ใบ ลง Avatar Zone ฝ่ายเรา$/.test(source);
  const exactKd02006 = /^อัตโนมัติ เมื่อ Avatar ใบนี้เป็นเป้าหมายการโจมตีหรือโจมตี\s*:\s*ธรณีสูบ 1 ใบ POWER \+1 จนจบเทิร์น$/.test(source);
  const exactKd02007 = /^(?:อัตโนมัติ\s+)?ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ(?:\s*\(ส่งการ์ดใบบนสุดจาก Deck ตกนรก\))?\s*:\s*สามารถอัญเชิญการ์ดใบนี้ลง Avatar Zone จากนรกได้$/.test(source);
  const exactKd02008 = /^ต่อเนื่อง เมื่อมีการ ธรณีสูบ จากความสามารถของการ์ดฝ่ายเรา ยกเว้น "นายนิรยบาล อ้วน" ธรณีสูบ เพิ่ม 2 ใบ$/.test(source);
  const exactKd02009 = /^เมื่อการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ\s*:\s*ทั้งสองฝ่าย ธรณีสูบ 2ใบ$/.test(source);
  const exactKd02014 = /^ธรณีสูบ 3 ใบ หลังจากนั้น จั่วการ์ด 1 ใบ ถ้าในนรกของเรามี Avatar \{symbol นรก\} ที่ชื่อไม่ซ้ำกันตั้งแต่ 5 ใบขึ้นไป จั่วการ์ด 2 ใบ แทน ถ้าการ์ดใบนี้ถูก ธรณีสูบ\s*:\s*สามารถ เนรเทศ การ์ดใบนี้ อัญเชิญ "นายนิรยบาล" 1 ใบ จากนรก ลง Avatar Zone ฝ่ายเรา$/.test(source);
  const exactKd02020 = /^เทิร์นละครั้ง สั่งใช้ ทิ้ง Avatar \{Symbol นรก\} 1 ใบจากบนมือ\s*:\s*อัญเชิญ Avatar "นายนิรยบาล" ค่า Cost ไม่เกิน 4 จาก นรกฝ่ายเรา 1 ใบ ลงบน Avatar Zone ฝ่ายเรา$/.test(source);
  // ไวรัสสายสืบ deck clauses
  const exactBt06030Mill = /^อัตโนมัติ เมื่อ Avatar ใบนี้ถูก ธรณีสูบ อัญเชิญ Avatar ใบนี้ ลงบน Avatar Zone ของฝ่ายเรา$/.test(source);
  const exactBt06030Bottom = /^อัตโนมัติ เมื่อ Avatar ใบนี้ ถูกทำลายจาก Avatar Zone ลงนรก นำ Avatar ใบนี้กลับเข้าใต้สุดของ Deck เราแทนการลงนรก$/.test(source);
  const exactVirusMilledExile = /^อัตโนมัติ เมื่อ Avatar ใบนี้ถูก ธรณีสูบ โดยการ์ด "ไวรัส"\s*:\s*เนรเทศ การ์ดใบนี้$/.test(source);
  const exactVirusDarkSummon = /^สั่งใช้ จากมิติมืด ถ้าใน มิติมืด มี Avatar "ไวรัส" ตั้งแต่ 5\s*ใบขึ้นไป ทิ้งการ์ดบนมือ 2 ใบ\s*:\s*อัญเชิญ Avatar ใบนี้ลง Avatar Zone เรา$/.test(source);
  const exactBt11020 = /^คำสั่งเสีย\s*:\s*ผู้เล่นทุกคน ธรณีสูบ 2 ใบ ถ้าการ์ดที่ถูก ธรณีสูบ ด้วยความสามารถนี้มี Avatar ตั้งแต่ 3 ใบขึ้นไป สามารถอัญเชิญ Avatar "ไวรัส" จาก มิติมืด สูงสุด 2 ใบ ที่ชื่อแตกต่างกันลง Avatar Zone เรา$/.test(source);
  const exactBt11021 = /^อัตโนมัติ เมื่อการ์ดใบนี้ถูกอัญเชิญ\s*:\s*ผู้เล่นทุกคน ธรณีสูบ 3 ใบ ถ้าในการ์ดที่ถูก ธรณีสูบ ด้วยความสามารถนี้มี Avatar ตั้งแต่ 4 ใบขึ้นไป สามารถเลือก Avatar บน Avatar Zone อีกฝ่าย 1 ใบ POWER - 2 จากนั้นเลือก Avatar "ไวรัส" บน Avatar Zone เรา 1 ใบ POWER\+2 จนจบเทิร์นเรา$/.test(source);
  const exactBt11022 = /^เทิร์นละครั้ง อัตโนมัติ เมื่อ Avatar ใบนี้โจมตี\s*:\s*ผู้เล่นทุกคน ธรณีสูบ 3 ใบ ถ้าในการ์ดที่ถูก ธรณีสูบ ด้วยความสามารถนี้มี Avatar ตั้งแต่ 4 ใบขึ้นไป สามารถทำให้ Avatar 1 ใบ ของฝ่ายตรงข้าม เสียความสามารถทั้งหมดและปรับพลังตั้งต้นเป็น 0 จนจบเทิร์น$/.test(source);
  const exactBt11059 = /^เนรเทศ Avatar "ไวรัส" ที่ไม่ใช่ \{only\} ในนรกเรา 2 ใบ จากนั้น ถ้าใน มิติมืด มี Avatar "ไวรัส" ตั้งแต่ 5 ใบขึ้นไป สามารถอัญเชิญ Avatar "ไวรัส" จาก มิติมืด 1 ใบลง Avatar Zone เรา$/.test(source);
  const exactBt11060 = /^เมื่อ Avatar อีกฝ่ายโจมตี เนรเทศ Avatar "ไวรัส" ที่ไม่ใช่ \{only\} ในนรกเรา 1 ใบ\s*:\s*ปรับ POWER ตั้งต้นของ Avatar ที่โจมตีให้กลายเป็น 0 จนจบการต่อสู้$/.test(source);
  const exactBt11069 = /^เทิร์นละครั้ง สั่+งใช้\s+เนรเทศ Avatar "ไวรัส" ที่ไม่ใช่ \{only\} ในนรกเรา 1 ใบ\s*:\s*อีกฝ่าย ธรณีสูบ 1 ใบ$/.test(source);
  const exactBt09030 = /^สั่งใช้ จากในนรก เมื่อมีการทิ้งการ์ดจากมือด้วยความสามารถการ์ดของฝ่ายเรา เนรเทศ Avatar ใบนี้ และ ธรณีสูบ 3 ใบ\s*:\s*จั่วการ์ด 1 ใบ ถ้าการ์ดที่ถูก ธรณีสูบ ด้วยความสามารถนี้มี "โพลิกอน" นํ้าการ์ด ที่มี "โพลิกอน" 1 ใบ จากที่ ธรณีสูบ ขึ้นมือ ถ้าการ์ดใบนั้นคือ ลูเซเน่ โพลิกอน สามารถ อัญเชิญ Avatar ใบนั้น ลง Avatar Zone แทนได้$/.test(source);
  const exactBt09031Act = /^เทิรน์ละครั้ง สั่งใช้ ทิ้งการ์ดบนมือ 1 ใบ\s*:\s*เนรเทศ \{Magic\} ในนรก 1 ใบ ที่ไม่ใช่ \{only\} จากนั้นใช้ ความสามารถของการ์ดใบนั้น ความสามารถนี้ถือเป็นการใช้ \{Magic\}$/.test(source);
  const exactBt09031Cont = /^ต่อเนื่อง ถ้าบน Avatar Zone ฝ่ายเรามี "จอมเวทย์" ใบอื่น อยู่ POWER \+1 แต่ถ้าบน Avatar Zone ฝ่ายเรามี "โพลิกอน" ใบอื่น POWER \+2 แทน$/.test(source);
  const exactBt04056 = /^Avatar ที่สวมใส่ POWER \+ 3$/.test(source);
  const exactBt05042Body = /^Avatar ที่ถูกอัญเชิญจะไม่รับผลจากความสามารถ Magic Card ของฝ่ายตรงข้าม จนจบเทิร์นต่อไปของฝ่ายตรงข้าม$/.test(source);
  const exactBt06049 = /^ส่ง Avatar "พลเอก" ที่ชื่อไม่ซ้ำกัน 3 ใบ จาก Avatar Zone ฝ่ายเราลงนรก\s*:\s*ส่งการ์ดบนสนามและบนมือของฝ่ายตรงข้ามทั้งหมดลงนรก และอัญเชิญ Avatar "ทหาร"\s+หรือ "รด\." ที่ชื่อไม่ซ้ำกัน จาก Deck เรา ได้มากสุด 3 ใบ ลงบน Avatar Zone ฝ่ายเรา จากนั้น สับ Deck$/.test(source);
  const exactBt06056Attack = /^เมื่อ Avatar ที่สวมใส่การ์ดใบนี้ สั่งโจมตี\s*:\s*POWER \+5 จนจบการต่อสู้ หลังจากนั้นทำลาย Avatar ที่สวมใส่การ์ดใบนี้$/.test(source);
  const exactBt08039Auto = /^อัตโนมัติ เมื่อมี Avatar "ทหาร" หรือ "รด\." เข้ามาใน Avatar Zone\s*:\s*Avatar ใบนี้ POWER\+1$/.test(source);
  const exactBt08039Act = /^เทิร์นละครั้ง สั่งใช้\s*:\s*สอดแนม 2 ใบ นำ Avatar "ทหาร" หรือ "รด\." ที่เป็น \{Symbol คน\} และไม่ได้ชื่อ ราชา รด\. จากที่สอดแนม 1 ใบ เข้ามาใน Avatar Zone ฝ่ายเรา การ์ดที่เหลือนำกลับเข้า Deck แล้วสับ$/.test(source);
  const exactBt08040 = /^ต่อเนื่อง Avatar \{Symbol คน\} สีเขียว ทุกใบบน Avatar Zone ฝ่ายเรา ได้รับชื่อ "ทหาร"?$/.test(source);
  const exactCc01019Act = /^เทิร์นละครั้ง สั่งใช้ สามารถเลือก Avatar บน Avatar Zone ของฝ่ายตรงข้าม 1 ใบ\s*:$/.test(source);
  const exactCc01019Body = /^ถ้า Avatar ที่เลือก อยู่ในสภาพตื่น ให้เปลี่ยนสภาพ Avatar ใบนั้นเป็นสภาพนอน Avatar ที่เลือกจะไม่สามารถเปลี่ยนเป็นสภาพตื่น ได้จนกว่า Avatar ใบนี้จะออกจาก Avatar Zone$/.test(source);
  const exactOdy1083 = /^ต่างฝ่ายต่างสั่ง Avatar โจมตีได้แค่ 1 ตัวต่อเทิร์น โดยที่การ์ดใบนี้จะอยู่บนสนามได้แค่ 4 เทิร์น$/.test(source);
  const exactBt05074 = /^ใน Main Phase ถัดไป สามารถ อัญเชิญ Avatar ที่ Cost 4 หรือต่ำกว่า 1 ใบ จากมือลงบน Avatar Zone ฝ่ายเรา$/.test(source);
  const exactBt05059 = /^ส่งการ์ด\s*คุณเชิดชัย\s*Super Air\s*,\s*เครื่องบิน\s*Super Air\s*และ\s*Avatar\s*"Super Air"\s*2\s*ใบ/.test(source);
  const exactBt09050Win = /^อัตโนมัติ\s+เมื่อมีการ์ด\s+วิญญาณร้าย\s+อยู่ใน\s+มิติมืด\s+3\s+ใบ\s+ด้วยวิธีนี้\s*:\s*ผู้เล่นจะชนะเกมทันที$/.test(source);
  const exactBt11056Win = /^อัตโนมัติ\s+ในช่วง\s+Draw Phase\s+เรา\s+หากมี\s+พระไตรปิฎก\s+3\s+ใบบน\s+Magic Zone\s+เรา/.test(source);
  const exactBt07034 = /^เทิร์นละครั้ง\s+สั่งใช้\s+จากบนมือ\s*:\s*ประกาศประเภทของการ์ดใบบนสุดของ\s*Deck\s*ฝ่ายตรงข้าม\s+จากนั้น\s+สอดแนม\s+Deck\s*ฝ่ายตรงข้าม\s*1\s*ใบ$/.test(source);
  const exactBt07035 = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*Avatar\s*:\s*ประกาศประเภทของการ์ดใบบนสุดของ\s*Deck\s*ฝ่ายตรงข้าม\s+จากนั้น\s+สอดแนม\s+Deck\s*ฝ่ายตรงข้าม\s*1\s*ใบ$/.test(source);
  const exactPoliceSubRule = /^-\s*ถ้าการ์ด(?:ใบนั้นเป็นประเภทที่เราประกาศไว้ข้างต้น|ที่สอดแนมไม่ใช่ประเภทการ์ดที่ประกาศ)/.test(source);
  const exactSuperAirPlane = /^สามารถใช้การ์ดนี้ได้ถ้าในเทิร์นนี้เรายังไม่ได้อัญเชิญ\s*Avatar\s*หรือ\s*อัญเชิญแค่\s*Avatar\s*"Super Air"\s*เท่านั้น\s*:\s*อัญเชิญการ์ดใบนี้เข้าสู่\s*Avatar Zone\s*ฝ่ายเราโดยจะเปลี่ยนการ์ดใบนี้เป็น\s*Avatar\s*\{\s*[Ss]ymbol\s+หุ่นยนต์\s*\}\s*Cost\s*5\s*GEM\s*0\s*POWER\s*5\s*หลังจากใช้การ์ดใบนี้\s*จนกว่าจะจบเทิร์นนี้เราจะไม่สามารถอัญเชิญ\s*Avatar\s*ได้\s*ยกเว้น\s*Avatar\s*"Super Air"?$/.test(source);
  const exactCc03019Juti = /^จุติ\s+เนรเทศ\s+Magic\s+"เครื่องบิน Super Air"\s+จากในนรกเรา\s*1\s*ใบ\s*:\s*นำ\s+Magic\s+"เครื่องบิน Super Air"\s+จากใน\s*Deck\s*1\s*ใบขึ้นมือจากนั้นสับ\s*Deck$/.test(source);
  const exactCc03019LastWords = /^คำสั่งเสีย\s*:\s*สามารถนำ\s+"เครื่องบิน Super Air"\s+จากในมิติมืดเรา\s+กลับเข้าใต้\s*Deck$/.test(source);
  const exactCc03020Juti = /^จุติ\s*:\s*นำ\s+Magic Card\s+"เครื่องบิน Super Air"\s+จากในมิติมืดเรา\s*1\s*ใบขึ้นมือ$/.test(source);
  const exactCc03020Cont = /^ต่อเนื่อง\s+เราสามารถใช้\s*\{magic\}\s*"เครื่องบิน Super Air"\s+เพิ่มได้อีก\s*1\s*ใบนอกเหนือจากการใช้\s*\{magic\}\s*ปกติ$/.test(source);
  const exactCc03044 = /^ทำลาย\s+"เครื่องบิน Super Air"\s+บน\s*Avatar Zone\s*เรา\s*1\s*ใบ\s*:\s*เลือก\s*Avatar\s*บน\s*Avatar Zone\s*ฝ่ายตรงข้าม\s*1\s*ใบไปวางไว้บนสุดของ\s*Deck\s*ฝ่ายตรงข้ามและ\s+สามารถอัญเชิญ\s*Avatar\s*"Super Air"\s*จากบนมือ\s*1\s*ใบลง\s*Avatar Zone\s*เรา$/.test(source);
  const exactBt01042 = /^เมื่อ\s*Avatar\s*บนสนามของเราถูกทำลายจากการต่อสู้\s*สามารถใช้การ์ดใบนี้ได้\s*:\s*เปลี่ยนการควบคุม\s*Avatar\s*ที่อยู่ในสภาพนอน\s*จากบนสนามอีกฝ่ายมาบนสนามฝ่ายเรา\s*แล้วนำการ์ดใบนี้ไปเป็น\s*Modification Magic\s*ถ้าการ์ดใบนี้ถูกทำลาย\s*ส่ง\s*Avatar\s*กลับขึ้นมือเจ้าของ$/.test(source);
  const exactColorAttackProtect = /^ต่อเนื่อง\s+Avatar\s+สี(?:แดง|ฟ้า|เขียว|ม่วง|ไร้สี)\s+ของฝ่ายตรงข้ามจะไม่สามารถเลือก\s*Avatar\s*ใบนี้\s*เป็นเป้าหมายการโจมตีได้$/.test(source);
  const exactBt09028RedAttack = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*Avatar\s*สีแดง\s*:\s*ส่ง\s*Avatar\s*ใบที่เป็นเป้าการโจมตีลงนรก$/.test(source);
  const exactBt10038Header = /^ต่อเนื่อง\s+Avatar\s+(?:ในนี้|ใบนี้)\s+ได้รับความสามารถตามจำนวน\s*Avatar\s*"แบงค์"\s*ที่ชื่อต่างกันในนรกเรา$/.test(source);
  const exactBt10038Banish = /^-\s*4\s*ชื่อ\s*อัตโนมัติ\s*เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*:\s*เนรเทศ\s*การ์ดใบบนสุดของ\s*Deck\s*ฝ่ายตรงข้าม\s*2\s*ใบ$/.test(source);
  const exactBt10038MagicImmune = /^-\s*8\s*ชื่อ\s*ต่อเนื่อง\s*Avatar\s*ใบนี้ไม่รับผลของ\s*Magic Card$/.test(source);
  const exactBt06022Header = /^ต่อเนื่อง\s+Avatar\s+ใบนี้\s+ได้รับความสามารถเพิ่มตามจำนวน\s*Avatar\s*"แบงค์"\s*ที่ชื่อต่างกันในนรกเรา$/.test(source);
  const exactBt06022Pow = /^-\s*5\s*ชื่อ\s*Avatar\s*ใบนี้\s*POWER\s*\+2$/.test(source);
  const exactBt06022Life = /^-\s*7\s*ชื่อ\s*อัตโนมัติ\s*เมื่อ\s*Avatar\s*ใบนี้\s*ทำลาย\s*Avatar\s*ของฝ่ายตรงข้ามจากการต่อสู้สำเร็จ\s*:\s*หงาย\s*LIFE Card\s*ฝ่ายตรงข้าม\s*1\s*ใบ$/.test(source);
  const exactBt06022NoReact = /^-\s*10\s*ชื่อ\s*อัตโนมัติ\s*เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*:\s*ฝ่ายตรงข้ามไม่สามารถใช้งาน\s*React Magic\s*ได้\s*จนจบการต่อสู้นั้น$/.test(source);
  const exactBt06022HellSummon = /^สั่งใช้\s+สามารถส่ง\s*Avatar\s*"แบงค์"\s*4\s*ใบจากบน\s*Avatar Zone\s*ฝ่ายเรา\s*ลงนรก\s*อัญเชิญ\s*Avatar\s*ใบนี้จากในนรกเรา\s*ลง\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactCc02002 = /^เทิร์นละครั้ง\s+สั่งใช้\s+จากในนรก\s+หากบน\s*Avatar Zone\s*ฝ่ายเราไม่มี\s*Avatar\s*ชื่อนี้อยู่\s+ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*:\s*อัญเชิญ\s*Avatar\s*ใบนี้\s+จากในนรก\s+ลงบน\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactPrmo114 = /^สั่งใช้\s+จากบนมือ\s+แสดงการ์ดใบนี้\s+และ\s+ทิ้งการ์ดใบอื่นจากมือกี่ใบก็ได้ให้\s*GEM\s*รวมกันให้เท่ากับ\s*3\s*\(ไม่สามารถทิ้งการ์ดที่ไม่มี\s*GEM\s*ได้\)\s*:\s*อัญเชิญการ์ดใบนี้\s+ลงบน\s*Avatar Zone\s*ฝ่ายเรา\s+โดยที่\s*POWER\s*ตั้งต้นของการ์ดใบนี้จะเท่ากับ\s*3$/.test(source);
  const exactBt06023 = /^สั่งใช้\s+เซ่นไหว้\s*Avatar\s*ใบนี้\s*ธรณีสูบ\s*3\s*ใบ\s*:\s*อัญเชิญ\s*Avatar\s*"แบงค์"\s*จากใน\s*Deck\s*เรา\s*ที่ไม่ใช่\s*\{only\}\s*1\s*ใบลง\s*Avatar Zone\s*ฝ่ายเรา\s*จากนั้นสับ\s*Deck$/.test(source);
  const exactBt10021Header = /^เทิร์นละครั้ง\s+สั่งใช้\s+ทิ้งการ์ดบนมือ\s*1\s*ใบ\s+เลือกปฏิบัติ\s*:$/.test(source) && !/พี่ซี๊ด\s+แก๊งขยะ/.test(fullCardText);
  const exactBt10021Opt1 = /^1\)\s*เลือก\s*Avatar\s*"แบงค์"\s*1\s*ใบ\s*ที่ไม่ใช่\s*\{only\}\s*จาก\s*Deck\s*เรา\s*และนำขึ้นมือ$/.test(source);
  const exactBt10021Opt2 = /^2\)\s*ส่ง\s*Avatar\s*"แบงค์"\s*1\s*ใบ\s*จาก\s*Deck\s*เรา\s*ลงนรก$/.test(source);
  const exactBt10021ShuffleTail = /^จากนั้นสับ\s*Deck$/.test(source);
  const exactBt07058Gate = /^ใช้ได้เมื่อบน\s*Avatar Zone\s*ฝ่ายเรา\s*มี\s*"แบงค์"\s*อยู่เท่านั้น$/.test(source);
  const exactBt07058Effect = /^สอดแนม\s*5\s*ใบ\s*เลือก\s*Avatar\s*"แบงค์"\s*2\s*ใบ\s*จากที่\s*สอดแนม\s*1\s*ใบลง\s*นรก\s*อีก\s*1\s*ใบ\s*นำขึ้นมือ\s*การ์ดที่เหลือนำกลับเข้า\s*Deck\s*แล้วสับ$/.test(source);
  const exactSd07022 = /^ใน\s*Main Phase\s*ถัดไป\s*สามารถ\s*อัญเชิญ\s*Avatar\s*สีฟ้า\s*ที่\s*Cost\s*4\s*หรือต่ำกว่า\s*1\s*ใบ\s*จากมือลงบน\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactBt12056 = /^ผู้เล่นทุกคนทิ้งการ์ดบนมือทั้งหมดและจั่วการ์ดตามจำนวนที่ทิ้ง$/.test(source);
  const exactSl02003 = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ประกาศโจมตี\s+และ\s+ในนรกเรามีการ์ด\s+ของขวัญที่เมียทิ้งไว้ให้\s*:\s*สุ่มทิ้งการ์ด\s*1\s*ใบบนมือของฝ่ายตรงข้าม$/.test(source);
  const exactCc02035 = /^เทิร์นละครั้ง\s+สั่งใช้\s+ทิ้งการ์ดจากบนมือ\s*1\s*ใบ\s*:\s*เลือกการ์ดในนรกเรา\s*1\s*ใบ\s*นำกลับเข้าใต้\s*Deck\s*จากนั้น\s*จั่วการ์ด\s*1\s*ใบ$/.test(source);
  const exactBt12017Header = /^จุติ\s+ถ้าบน\s*Avatar Zone\s*เรา\s*มี\s*Avatar\s*"ปาร์ตี้ผู้กล้า"\s*ใบอื่น\s*:\s*ทอยลูกเต๋า\s*1\s*ครั้ง$/.test(source);
  const exactBt12017Branch = /^ถ้าออก(?:คู่\s+ฝ่ายตรงข้าม\s+ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*หากไม่มีการ์ดบนมือให้ทิ้ง\s*เราจั่วการ์ด\s*1\s*ใบ|คี่\s+เลือก\s*Avatar\s*ฝ่ายตรงข้ามบน\s*Avatar Zone\s*1\s*ใบ\s*POWER\s*-1\s*หากฝ่ายตรงข้ามไม่มี\s*Avatar\s*เลือก\s*"ปาร์ตี้ผู้กล้า"\s*บน\s*Avatar Zone\s*เรา\s*1\s*ใบ\s*POWER\s*\+1)$/.test(source);
  const exactBt12016 = /^สั่งใช้\s+ถ้าบน\s*Avatar Zone\s*เรา\s*ไม่มี\s*"ฮิมไลน์"\s*และใน\s*มิติมืด\s*ไม่มี\s+ฮิตเตอร์\s+นักบวชแห่งปาร์ตี้ผู้กล้า\s*:\s*เนรเทศ\s+การ์ดใบนี้\s+และ\s+อัญเชิญ\s*"ฮิมไลน์"\s*จากใน\s*นรกเรา\s*1\s*ใบ\s+และ\s+สามารถนำ\s*"สมบัติศักดิ์สิทธิ์"\s*1\s*ใบ\s*จากใน\s*Deck\s*มาสวมใส่ให้\s*การ์ดที่อัญเชิญมา\s*จากนั้นสับ\s*Deck$/.test(source);
  const exactBt12014Cont = /^ต่อเนื่อง\s+ตราบเท่าที่\s*Avatar\s*ใบนี้สวมใส่\s*การ์ด\s*"สมบัติศักดิ์สิทธิ์"\s*POWER\s*ตั้งต้นของการ์ดใบนี้จะเท่ากับ\s*7$/.test(source);
  const exactBt12014Replace = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ถูกทำลาย\s+ขณะที่\s*Avatar\s*ใบนี้\s*ไม่มี\s*\{mod\}\s*สวมใส่อยู่\s*:\s*นำ\s*\{mod\}\s*"สมบัติศักดิ์สิทธิ์"\s*จากนรก\s*1\s*ใบ\s*มาสวมใส่ให้กับ\s*Avatar\s*ใบนี้\s*แทนการถูกทำลาย\s*และสามารถเปลี่ยนสภาพ\s*Avatar\s*ใบนี้\s*เป็นสภาพตื่น\s*ความสามารถนี้\s*ใช้ได้เพียง\s*1\s*ครั้งต่อการอัญเชิญ$/.test(source);
  const exactBt12068Header = /^ถ้า\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ชื่อว่า\s*"ฮิมไลน์"\s*ได้รับความสามารถต่อไปนี้ทั้งหมด$/.test(source);
  const exactBt12068BattleHell = /^\{red\s*-\s*"อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ต่อสู้กับ\s*Avatar\s*\{Symbol\s+นรก\}\s*:\s*Avatar\s*ใบนี้\s*POWER\s*\+2\s*จนจบการต่อสู้"$/.test(source);
  const exactBt12068ImmuneHell = /^-\s*"ต่อเนื่อง\s+Avatar\s*ใบนี้\s*ไม่รับผลความสามารถจากการ์ด\s*\{Symbol\s+นรก\}"\}$/.test(source);
  const exactBt12068ReturnDeck = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ถูกทำลาย\s*:\s*นำการ์ดใบนี้กลับเข้า\s*Deck\s*แทนการถูกทำลาย$/.test(source);
  const exactBt12065 = /^สามารถใช้ได้เมื่อบน\s*Avatar Zone\s*เรา\s*มี\s*"ฮิมไลน์"\s*เมื่อ\s*Avatar\s*ของเราใบอื่นนอกจาก\s*"ฮิมไลน์"\s*ตกเป็นเป้าหมายการโจมตี\s*โดยการนำ\s*\{mod\}\s*ที่สวมใส่อยู่กับ\s*"ฮิมไลน์"\s*1\s*ใบ\s*กลับเข้าใต้\s*Deck\s*:\s*เปลี่ยนเป้าหมายการโจมตีมาที่\s*"ฮิมไลน์"\s*แทน$/.test(source);
  const exactBt09032Hand = /^สั่งใช้\s+จากบนมือ\s*:\s*เมื่อฝ่ายตรงข้าม\s*ทำการอัญเชิญ\s*Avatar\s*ตั้งแต่\s*ใบที่\s*3\s*ขึ้นไป\s*ในเทิร์นนี้\s*อัญเชิญ\s*Avatar\s*ใบนี้ลงบน\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactBt09032Wipe = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ถูกอัญเชิญ\s*:\s*ฝ่ายตรงข้าม\s*เลือก\s*Avatar\s*บน\s*Avatar Zone\s*ของตนเอง\s*1\s*ใบ\s*ส่ง\s*Avatar\s*บน\s*Avatar Zone\s*ของฝ่ายตรงข้ามทุกใบลงนรก\s*ยกเว้นใบที่เลือก$/.test(source);
  const exactRm01021Hand = /^สั่งใช้\s*:\s*เมื่อ\s*Avatar\s*"จ่ามะนาว"\s*ที่\s*Cost\s*3\s*หรือต่ำกว่า\s*ใน\s*Avatar Zone\s*ฝ่ายเรา\s*ถูกทำลาย\s*สามารถอัญเชิญการ์ดใบนี้จากบนมือได้\s*โดยการจ่าย\s*Cost\s*ถ้าอยู่ในสถานะสาหัส\s*สามารถอัญเชิญด้วยความสามารถนี้ได้โดยไม่ต้องจ่าย\s*Cost$/.test(source);
  // Phase 13.5 — Mango Order (ภาคีมะม่วง) Deck #4 Certification
  const exactMangoLastWords = /^คำสั่งเสีย\s*:\s*ถ้าถูกทำลายจาก\s*Avatar Zone\s*โดยการ์ดฝ่ายตรงข้าม\s*หรือการ์ด\s*"มะม่วง"\s*นำการ์ดใบนี้ไปวางไว้บน\s*Magic Zone\s*เรา$/.test(source);
  const exactBt10040Juti = /^จุติ\s*:\s*นำ\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*และไม่ใช่\s*\{only\}\s*1\s*ใบ\s*จาก\s*Deck\s*มาวางไว้บน\s*Magic Zone\s*ฝ่ายเรา\s*ถ้า\s*Avatar\s*ใบนั้นคือ\s*ต้นมะม่วง\s*สามารถนำ\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*อีก\s*1\s*ใบ\s*จาก\s*Deck\s*หรือ\s*นรก\s*มาวางไว้\s*บน\s*Magic Zone\s*ฝ่ายเรา\s*จากนั้น\s*สับ\s*Deck$/i.test(source);
  const exactBt10041End = /^อัตโนมัติ\s+ในช่วง\s*End Phase\s*ถ้าบน\s*Magic Zone\s*เรามี\s*ต้นมะม่วง\s*:\s*เปลี่ยน\s*Avatar\s*ใบนี้เป็นสภาพตื่น\s*และ\/หรือ\s*POWER\s*\+2\s*จนถึง\s*Draw Phase\s*ต่อไปของเรา$/.test(source);
  const exactBt10042Cont = /^ต่อเนื่อง\s+ตราบเท่าที่การ์ดใบนี้อยู่บน\s*Magic Zone\s*Avatar\s*ต้นมะม่วง\s*ทุกใบบน\s*Magic Zone\s*เราจะไม่ถูกทำลายจากความสามารถการ์ดฝ่ายตรงข้าม$/.test(source);
  const exactBt10063React = /^ทำลาย\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*1\s*ใบ\s*Avatar Zone\s*เรา\s*:\s*ทำลาย\s*การ์ด\s*1\s*ใบบน\s*สนาม\s*ฝ่ายตรงข้าม$/i.test(source);
  const exactBt11070Header = /^ความสามารถ\s*ของการ์ดใบนี้จะเพิ่มขึ้นตามจำนวน\s*ต้นมะม่วง\s*ใน\s*Magic Zone\s*เรา$/.test(source);
  const exactBt11070Tier1 = /^1\s*ใบ\s*การ์ดใบนี้จะไม่ถูกทำลายจากความสามารถการ์ด$/.test(source);
  const exactBt11070Tier2 = /^2\s*ใบ\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*บน\s*Avatar Zone\s*เรา\s*POWER\s*\+1$/i.test(source);
  const exactBt11070Tier3 = /^3\s*ใบ\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*บนสนามเราจะไม่ถูกเล็งเป้าด้วยความสามารถการ์ดฝ่ายตรงข้าม$/i.test(source);
  const exactBt11070Tier4 = /^4\s*ใบ\s*เทิร์นละครั้ง\s*สั่งใช้\s*:\s*นำ\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*1\s*ใบ\s*จากนรกเรามาวางไว้บน\s*Magic Zone\s*เรา$/i.test(source);
  const exactBt12046Juti = /^จุติ\s*:\s*อัญเชิญ\s*Avatar\s*ต้นมะม่วง\s*1\s*ใบ\s*จาก\s*นรกเรา\s*ลงบน\s*Avatar Zone\s*เรา\s*Avatar\s*ที่อัญเชิญมา\s*ได้รับ\s*POWER\s*\+2\s*และ\s*\{red\s*"คำสั่งเสีย\s*:\s*ถ้าถูกทำลายจาก\s*Avatar Zone\s*โดยการ์ดฝ่ายตรงข้าม\s*หรือการ์ด\s*"มะม่วง"\s*นำการ์ดใบนี้ไปวางไว้บน\s*Magic Zone\s*เรา"\}$/.test(source);
  const exactBt12047Attack = /^เทิร์นละครั้ง\s+อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้โจมตี\s+ถ้า\s*Magic Zone\s*เรามี\s*ต้นมะม่วง\s*:\s*เปลี่ยนสภาพ\s*Avatar\s*ใบนี้เป็นสภาพตื่น$/.test(source);
  const exactCc01050Header = /^เทิร์นละครั้ง\s+เลือกปฏิบัติ$/.test(source);
  const exactCc01050Opt1 = /^1\)\s*ทิ้งการ์ดจากบนมือเรา\s*1\s*ใบ\s*:\s*สอดแนม\s*Deck\s*ฝ่ายเรา\s*3\s*ใบ\s*เลือก\s*Avatar\s*1\s*ใบ\s*จากการ์ดที่สอดแนม\s*มาวางไว้ที่\s*Magic Zone\s*ฝ่ายเราในสภาพตื่น\s*การ์ดที่เหลือนำไว้ใต้\s*Deck$/.test(source);
  const exactCc01050Opt2 = /^2\)\s*เลือก\s*Avatar\s*ใน\s*Magic Zone\s*ฝ่ายเรา\s*1\s*ใบ\s*:\s*อัญเชิญ\s*การ์ดใบนั้น\s*มาบน\s*Avatar Zone\s*ฝ่ายเราในสภาพตื่น$/.test(source);
  const exactCc03021Hand = /^สั่งใช้\s+จากบนมือ\s+ส่ง\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*2\s*ใบ\s*จาก\s*Magic Zone\s*เราลงนรก\s*:\s*อัญเชิญ\s*การ์ดใบนี้ลง\s*Avatar Zone\s*เรา$/i.test(source);
  const exactCc03021Cont = /^ต่อเนื่อง\s+ถ้า\s*Magic Zone\s*เรา\s*ไม่มี\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*ส่ง\s*Avatar\s*ใบนี้ลงนรก$/i.test(source);
  const exactPrmo140MagicZone = /^สั่งใช้\s+จากบน\s*Magic Zone\s*:\s*ส่ง\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*ใบอื่น\s*5\s*ใบ\s*บน\s*Magic Zone\s*เรา\s*ลงนรก\s*อัญเชิญ\s*จุติ\s*การ์ดใบนี้$/i.test(source);
  const exactPrmo140Juti = /^จุติ\s*:\s*นำ\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*symbol\s+ต้นไม้\s*\}\s*กี่ใบก็ได้\s*จากนรกเรา\s*ที่ชื่อไม่ซ้ำกัน\s*จากนรกเรา\s*มาวางไว้บน\s*Magic Zone\s*เรา$/i.test(source);
  const exactPrmo140Cont = /^ต่อเนื่อง\s+POWER\s*\+1\s*ตามจำนวน\s*ต้นมะม่วง\s*บน\s*Magic Zone\s*เรา$/.test(source);
  const exactPrmo140Act = /^เทิร์นละครั้ง\s+สั่งใช้\s*:\s*อัญเชิญ\s*จุติ\s*Avatar\s*"มะม่วง"\s*1\s*ใบ\s*จาก\s*Magic Zone\s*เรา\s*ลงบน\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactPrmo153Juti = /^จุติ\s*:\s*เลือก\s*Avatar\s*1\s*ใบ\s*ที่มี\s*Cost\s*2\s*หรือ\s*ต่ำกว่า\s*บน\s*Avatar Zone\s*ฝ่ายตรงข้าม\s*ทำลาย\s*Avatar\s*ใบที่เลือก\s*ต่อจำนวน\s*ต้นมะม่วง\s*ใน\s*Magic Zone\s*เรา\s*1\s*ใบ\s*Cost\s*ของ\s*Avatar\s*ที่จะสามารถทำลายได้จะเพิ่มขึ้นอีก\s*1$/.test(source);
  const exactBt02006RichMan = /^อัตโนมัติ\s+เทิร์นละครั้ง\s+ในเทิร์นใครก็ได้\s+เมื่ออีกฝ่ายใช้ความสามารถการ์ด\s+นำการ์ด\s*1\s*ใบ\s*บนมือเราให้อีกฝ่าย\s*:\s*ยกเลิกความสามารถของการ์ดนั้น\s*และในเทิร์นนี้เราไม่สามารถใช้\s*React Magic\s*ได้$/.test(source);
  const exactBt03057ExpensiveKingdom = /^สั่งใช้\s+เมื่อ\s+ผลรวมของ\s*Cost\s*ของ\s*Avatar\s*บน\s*Avatar Zone\s*ของฝ่ายตรงข้ามรวมกันเป็น\s*4\s*หรือ\s*น้อยกว่า\s*ทิ้งการ์ดจากบนมือเรา\s*1\s*ใบ\s*:\s*นำ\s*["“]ราชาอาณาจักรของแพง\s+พระเจ้านิโคไล["”]\s*จากใน\s*Deck\s*ขึ้นมือเรา\s*1\s*ใบ\s*หลังจากนั้น\s*สับ\s*Deck$/.test(source);
  const exactBt10003ModalHeader = /^เทิร์นละครั้ง\s+สั่งใช้\s+ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*เลือกปฏิบัติ\s*:$/.test(source) && /พี่ซี๊ด\s+แก๊งขยะ/.test(fullCardText);
  const exactBt10003Opt1 = /^1\.\s*นำ\s*Avatar\s*["“]พี่ซี๊ด\s+แก๊งขยะ["”]\s*1\s*ใบจาก\s*Deck\s*เรา\s*ขึ้นมือ\s*จากนั้นสับ\s*Deck$/.test(source);
  const exactBt10003Opt2 = /^2\.\s*นำ\s*Avatar\s*["“]เบรกเกต\s+แก๊งขยะ["”]\s*1\s*ใบจาก\s*Deck\s*เรา\s*ขึ้นมือ\s*จากนั้นสับ\s*Deck$/.test(source);
  const exactBt10003UniteBuff = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ได้รับ\s*สามัคคี\s*โดย\s*Avatar\s*พี่ซี๊ด\s+แก๊งขยะ\s*:\s*Avatar\s*["“]แก๊งขยะ["”]\s*ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*POWER\s*\+1$/.test(source);
  const exactBt10013Juti = /^จุติ\s*:\s*นำ\s*Avatar\s*["“]พี่บูม\s+แก๊งขยะ["”]\s*1\s*ใบจาก\s*Deck\s*เรา\s*ขึ้นมือ\s*และสับ\s*Deck\s*ในเทิร์นนี้\s*Cost\s*บนมือของ\s*Avatar\s*["“]พี่บูม\s+แก๊งขยะ["”]\s*-1\s*จนจบเทิร์น$/.test(source);
  const exactBt10013UniteSummon = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ได้รับ\s*สามัคคี\s*โดย\s*Avatar\s*พี่ซี๊ด\s+แก๊งขยะ\s*:\s*อัญเชิญ\s*Avatar\s*["“]แก๊งขยะ["”]\s*จากนรกฝ่ายเราชื่อแตกต่างกันได้มากสุด\s*2\s*ใบ\s*\(อย่างน้อย\s*1\)\s*ที่ไม่ใช่ชื่อเดียวกันกับ\s*Avatar\s*ใบนี้$/.test(source);
  const exactBt10032HellSummon = /^เทิร์นละครั้ง\s+สั่งใช้\s+จากนรก\s+ถ้าในเทิร์นนี้เราอัญเชิญ\s*Avatar\s*["“]แก๊งขยะ["”]\s*และบน\s*Avatar Zone\s*ฝ่ายเราไม่มี\s*Avatar\s*["“]พี่ซี๊ด\s+แก๊งขยะ["”]\s*ทิ้งมือ\s*1\s*ใบ\s*:\s*อัญเชิญ\s*Avatar\s*ใบนี้\s*ลงบน\s*Avatar Zone\s*ฝ่ายเรา$/.test(source);
  const exactBt10047UniteWake = /^อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ได้รับ\s*สามัคคี\s*โดย\s*Avatar\s*พี่ซี๊ด\s+แก๊งขยะ\s*:\s*เปลี่ยนสภาพ\s*Avatar\s*ใบนี้เป็นสภาพตื่น$/.test(source);
  const starterInherent = exactKd02001Scout || exactKd02007 || exactKd02008 || exactKd02009 ||
    exactBt06030Mill || exactBt06030Bottom || exactVirusMilledExile || exactBt09031Cont ||
    exactBt04056 || exactBt05042Body || exactBt06056Attack || exactBt08040 || exactCc01019Body || exactOdy1083 || exactPoliceSubRule ||
    exactCc03020Cont ||
    exactColorAttackProtect || exactBt09028RedAttack ||
    exactBt10038Header || exactBt10038MagicImmune ||
    exactBt06022Header || exactBt06022Pow || exactBt06022Life || exactBt06022NoReact ||
    exactBt10021Opt1 || exactBt10021Opt2 || exactBt10021ShuffleTail || exactBt07058Gate || exactBt12017Branch ||
    exactBt12014Cont || exactBt12014Replace || exactBt12068Header || exactBt12068BattleHell || exactBt12068ImmuneHell || exactBt12068ReturnDeck ||
    exactBt10042Cont || exactBt11070Header || exactBt11070Tier1 || exactBt11070Tier2 || exactBt11070Tier3 ||
    exactCc01050Opt1 || exactCc01050Opt2 || exactCc03021Cont || exactPrmo140Cont ||
    exactBt10003Opt1 || exactBt10003Opt2;
  const starterEffectHandled = exactBt02012 || exactBt07028 || exactKd02001Hand || exactKd02001Wipe ||
    exactKd02002 || exactKd02003 || exactKd02005 || exactKd02006 || exactKd02014 || exactKd02020 ||
    exactVirusDarkSummon || exactBt11020 || exactBt11021 || exactBt11022 || exactBt11059 ||
    exactBt11060 || exactBt11069 || exactBt09030 || exactBt09031Act ||
    exactBt06049 || exactBt08039Auto || exactBt08039Act || exactCc01019Act || exactBt05074 ||
    exactBt05059 || exactBt09050Win || exactBt11056Win || exactBt07034 || exactBt07035 ||
    exactSuperAirPlane || exactCc03019Juti || exactCc03019LastWords || exactCc03020Juti || exactCc03044 || exactBt01042 ||
    exactBt10038Banish || exactBt06022HellSummon || exactCc02002 || exactPrmo114 || exactBt06023 || exactBt10021Header || exactBt07058Effect ||
    exactSd07022 || exactBt12056 || exactSl02003 || exactCc02035 || exactBt12017Header || exactBt12016 ||
    exactBt12065 || exactBt09032Hand || exactBt09032Wipe || exactRm01021Hand ||
    exactMangoLastWords || exactBt10040Juti || exactBt10041End || exactBt10063React || exactBt11070Tier4 ||
    exactBt12046Juti || exactBt12047Attack || exactCc01050Header || exactCc03021Hand ||
    exactPrmo140MagicZone || exactPrmo140Juti || exactPrmo140Act || exactPrmo153Juti ||
    exactBt02006RichMan || exactBt03057ExpensiveKingdom || exactBt10003ModalHeader || exactBt10003UniteBuff ||
    exactBt10013Juti || exactBt10013UniteSummon || exactBt10032HellSummon || exactBt10047UniteWake;
  // Phase 13.8b — Migraine Batch 1 bespoke cards (KD04-014 / BT04-053, RM01-011, CC03-049)
  // KD04-014 & BT04-053 ("ไบโพล่า ชิลด์"): once-per-turn d6 exit prevention enforced in gameRules.moveCardBetweenZones.
  const exactKd04014 = /^เทิร์นละครั้ง\s+(?:อัตโนมัติ\s+)?เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้จะออกจากสนามโดยการ์ดฝ่ายตรงข้าม\s*:\s*ทอยลูกเต๋า\s*1\s*ครั้ง\s*ถ้าออกเลขคู่\s*Avatar\s*ที่สวมใส่การ์ดใบนี้จะไม่ถูกนำออกจากสนาม$/u.test(source);
  // RM01-011 ("หุ่นนักรบผู้กล้าปีศาจ : อีวิลไมเกรน"): จุติ mill 5 + recover Hero Weapon from Hell; OPT on Hero Weapon Modification scout opponent top deck.
  const exactRm01011Juti = /^จุติ\s+ธรณีสูบ\s*5\s*ใบ\s*:\s*นำ\s*["“]อาวุธหุ่นนักรบผู้กล้า["”]\s*จากในนรกเรา\s*1\s*ใบ\s*ขึ้นมือ$/u.test(source);
  const exactRm01011ModScout = /^เทิร์นละครั้ง\s+สั่งใช้\s+เมื่อมีการใช้\s+Modification\s+Magic\s+["“]อาวุธหุ่นนักรบผู้กล้า["”]\s*:\s*สอดแนม\s+Deck\s+ฝ่ายตรงข้าม\s*1\s*ใบ\s+ถ้าเป็น\s+Magic\s+Card\s+ส่งลงนรก\s+แต่ถ้าไม่ใช่\s+ให้นำไว้ใต้\s+Deck$/u.test(source);
  // CC03-049 ("อาวุธหุ่นนักรบผู้กล้า แคนเซอร์บลาสเตอร์"): on-equip optional destroy 1 opponent Magic Zone card; OPT when attacking discard 2 to wake host Avatar.
  const exactCc03049Equip = /^อัตโนมัติ\s+เมื่อสวมใส่การ์ดใบนี้\s*:\s*สามารถทำลายการ์ดบน\s+Magic\s+Zone\s+ฝ่ายตรงข้าม\s*1\s*ใบ$/u.test(source);
  const exactCc03049AttackWake = /^เทิร์นละครั้ง\s+สั่งใช้\s+เมื่อโจมตี\s+ทิ้งการ์ดบนมือ\s*2\s*ใบ\s*:\s*เปลี่ยนสภาพ\s+Avatar\s+ที่สวมใส่การ์ดนี้เป็นสภาพตื่น$/u.test(source);
  // Phase 13.8b — Migraine Batch 2 bespoke cards (KD04-017/CC01-049, KD04-004/BT06-009/PRMO-074, CC03-004)
  // KD04-017 & CC01-049 ("Micro Plaza สะพานพลาสติก"): OPT in Main Phase discard 1 -> search 1 Modification Magic from Deck to hand -> shuffle Deck.
  const exactKd04017 = /^เทิร์นละครั้ง\s*ใน\s*Main\s*Phase\s*:\s*สามารถ\s+ทิ้งการ์ดจากบนมือ\s*1\s*ใบ\s+นำ\s+Modification\s+Magic\s*1\s*ใบ\s+จาก\s*(?:ใน\s*)?Deck\s*ฝ่ายเราขึ้นมือ\s+จากนั้น\s*สับ\s*Deck$/u.test(source);
  // KD04-004 ("โปรโตไมเกรน"): any battle destruction; BT06-009 & PRMO-074 reprints: attacking battle destruction.
  const exactKd04004Any = /^สั่งใช้\s+เมื่อ\s*Avatar\s*ใบนี้\s+ทำลาย\s*Avatar\s*ฝ่ายตรงข้ามสำเร็จจากการต่อสู้\s*:\s*ส่ง\s*Avatar\s*ใบนี้ลงนรก\s+และ\s*อัญเชิญ\s+จุติ\s+หุ่นนักรบผู้กล้า\s*:\s*ไมเกรน\s+จาก\s*Deck\s*เรา\s+จากนั้นสับ\s*Deck\s+ถ้า\s*Avatar\s*ใบนี้มีการ์ดสวมใส่อยู่\s+ให้นำการ์ดที่สวมใส่อยู่ทั้งหมด\s+ไปสวมใส่ให้\s*Avatar\s*ที่อัญเชิญมาด้วยความสามารถนี้แทน$/u.test(source);
  const exactKd04004Attack = /^สั่งใช้\s+เมื่อ\s*Avatar\s*ใบนี้\s+โจมตีและทำลาย\s*Avatar\s*ฝ่ายตรงข้ามสำเร็จจากการต่อสู้\s*:\s*ส่ง\s*Avatar\s*ใบนี้ลงนรก\s+และ\s*อัญเชิญ\s+จุติ\s+หุ่นนักรบผู้กล้า\s*:\s*ไมเกรน\s+จาก\s*Deck\s*เรา\s+จากนั้นสับ\s*Deck\s+ถ้า\s*Avatar\s*ใบนี้มีการ์ดสวมใส่อยู่\s+ให้นำการ์ดที่สวมใส่อยู่ทั้งหมด\s+ไปสวมใส่ให้\s*Avatar\s*ที่อัญเชิญมาด้วยความสามารถนี้แทน$/u.test(source);
  // CC03-004 ("โพสโดรมไมเกรน"): Clause 1 hand-reactive summon + attach Hero Weapon Mod from Hell; Clause 2 Battle Phase start evolve from Hell with Mod Transfer.
  const exactCc03004Hand = /^สั่งใช้\s+จากบนมือ\s+เมื่อ\s*Avatar\s*["“]ไมเกรน["”]\s*บน\s*Avatar\s+Zone\s*เราที่มีชื่อต่างจากการ์ดใบนี้ถูกส่งลงนรกในเทิร์นฝ่ายตรงข้าม\s*:\s*อัญเชิญ\s*Avatar\s*ใบนี้\s+และ\s+เลือก\s*\{mod\}\s*["“]อาวุธหุ่นนักรบผู้กล้า["”]\s*จากนรกเรา\s*1\s*ใบมาติดให้\s*Avatar\s*ใบนี้$/u.test(source);
  const exactCc03004Battle = /^อัตโนมัติ\s+ถ้า\s*Avatar\s*ใบนี้\s*POWER\s*6\s*หรือมากกว่าในช่วงเริ่ม\s*Battle\s+Phase\s+โดยการส่งการ์ดใบนี้ลงนรก\s*:\s*อัญเชิญ\s*Avatar\s*["“]ไมเกรน["”]\s*1\s*ใบ\s+ที่มี\s*POWER\s*ตั้งต้น\s*น้อยกว่าหรือเท่ากับ\s*POWER\s*ของการ์ดใบนี้\s+จากนรกเรา\s+ถ้า\s*Avatar\s*ใบนี้มีการ์ดสวมใส่อยู่\s+ให้นำการ์ดที่สวมใส่อยู่ทั้งหมด\s+มาติดให้\s*Avatar\s*ที่อัญเชิญมาด้วยความสามารถนี้แทน$/u.test(source);
  // Phase 13.8c — Migraine Batch 3 bespoke cards (CC01-045, KD04-001, KD04-012)
  // CC01-045 ("กฎร้าน"): React Magic requiring both players to control an Avatar -> reveal bottom of each Deck, compare Avatar Cost, winner chooses 1) send opp Avatar to Hell or 2) return any field Avatar to owner's Deck & shuffle.
  const exactCc01045Header = /^เมื่อทั้ง\s*2\s*ฝ่าย\s*ควบคุม\s*Avatar\s*บน\s*Avatar\s+Zone\s*:$/u.test(source) && /แสดงการ์ดใบล่างสุดของ\s*Deck/.test(fullCardText);
  const exactCc01045Body = /^แสดงการ์ดใบล่างสุดของ\s*Deck\s*แต่ละฝ่าย\s+ให้นำ\s*Cost\s*ของ\s*Avatar\s*ที่แสดงมาเทียบกัน\s+ถ้าไม่ใช่การ์ด\s*Avatar\s*จะถือว่าค่า\s*Cost\s*เป็น\s*0$/u.test(source);
  const exactCc01045ChoiceHeader = /^ฝ่ายไหนที่มี\s*Cost\s*เยอะกว่า\s*ได้สิทธิ์เลือกปฏิบัติ\s*:$/u.test(source);
  const exactCc01045Opt1 = /^1\)\s*ส่ง\s*Avatar\s*1\s*ใบ\s*บน\s*Avatar\s+Zone\s*ฝ่ายตรงข้าม\s*ลงนรก$/u.test(source);
  const exactCc01045Opt2 = /^2\)\s*นำ\s*Avatar\s*1\s*ใบ\s*บนสนามกลับเข้า\s*Deck\s*เจ้าของ\s*แล้วสับ$/u.test(source);
  const exactCc01045Tie = /^หากเท่ากันจะไม่มีผลใดเกิดขึ้น$/u.test(source);
  // KD04-001 ("ราชันย์หุ่นนักรบผู้กล้า : คริติคอล ไมเกรน"): Continuous control-change immunity + OPT exile 3 distinct-named "ไมเกรน" Avatars from Hell -> modal.
  // Printed DB text uses literal typo "อาวุรหุ่นนักรบผู้กล้า" (ร instead of ธ); accept both [ธร].
  const exactKd04001Header = /^ต่อเนื่อง\s+Avatar\s+ใบนี้ไม่สามารถถูกเปลี่ยนการควบคุมได้\s+เทิร์นละครั้ง\s+สั่งใช้\s+เนรเทศ\s+Avatar\s*["“]ไมเกรน["”]\s*ที่ชื่อ\s+แตกต่างกัน\s*3\s*ใบจากนรก\s*:\s*เลือกปฏิบัติ$/u.test(source);
  const exactKd04001Opt1 = /^1\)\s*เลือก\s*\{mod\}\s*["“]อาวุ[ธร]หุ่นนักรบผู้กล้า["”]\s*จากนรกได้มากสุด\s*2\s*ใบมาสวมใส่ให้\s*Avatar\s*ใบนี้$/u.test(source);
  const exactKd04001Opt2 = /^2\)\s*ได้รับ\s*["“]\s*อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้ทำลาย\s*Avatar\s*ฝ่ายตรงข้ามจากการต่อสู้\s*:\s*ทำความเสียหายต่อ\s*LIFE\s*Card\s*ฝ่ายตรงข้าม\s*1\s*ครั้ง\s*["”]\s*จนจบเทิร์น$/u.test(source);
  // KD04-012 ("สุดยอดท่าไม้ตายผู้กล้า THE END"): Clause 1 Normal cast grant simultaneous battle vs all opp Avatars; Clause 2 Hell exile attach distinct-named Hero Weapon mods; Clause 3 scout/mill-by-Migraine return to hand.
  const exactKd04012Cast = /^เลือก\s*Avatar\s*["“]ไมเกรน["”]\s*1\s*ใบ\s*บน\s*Avatar\s+Zone\s*ฝ่ายเรา\s*:\s*Avatar\s*ใบที่เลือก\s*ได้รับ\s*["“]\s*อัตโนมัติ\s+เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*:\s*Avatar\s*ใบนี้จะทำการต่อสู้กับ\s*Avatar\s*บน\s*Avatar\s+Zone\s*ฝ่ายตรงข้าม\s*ทุกใบพร้อมกัน\s*["”]\s*จนจบเทิร์น$/u.test(source);
  const exactKd04012HellAct = /^สั่งใช้\s+เนรเทศ\s+การ์ดใบนี้ในนรก\s*:\s*นำ\s+Modification\s+Magic\s*["“]อาวุธหุ่นนักรบผู้กล้า["”]\s*จากนรกชื่อแตกต่างกันกี่ใบก็ได้\s+มาสวมใส่ให้\s*Avatar\s*["“]ไมเกรน["”]\s*1\s*ใบ\s*บน\s*Avatar\s+Zone\s*ฝ่ายเรา$/u.test(source);
  const exactKd04012ScoutMill = /^ถ้าการ์ดใบนี้ถูก\s*ธรณีสูบ\s*หรือ\s*สอดแนม\s*ด้วย\s*Avatar\s*["“]ไมเกรน["”]\s*:\s*นำการ์ดใบนี้ขึ้นมือ$/u.test(source);
  // "GHD โคลค" (KD04-015): inherent symbol-lock enforced by layers.calculateEffectiveSymbol.
  const exactKd04015 = /^Avatar\s*ที่สวมใส่การ์ดใบนี้\s*จะไม่ถูกเปลี่ยน\s*Symbol$/u.test(source);
  // "ยานเกราะผู้กล้า : ไดบาเรีย" (KD04-005): summon-cost draw hook lives in gameRules.applySummonCostHooks.
  const exactKd04005 = /^ถ้าการ์ดใบนี้ถูกใช้เป็น Cost ในการอัญเชิญ\s*:\s*จั่วการ์ด\s*1\s*ใบ$/u.test(source);
  // Hoan Krasae Control Batch — BT10-031, BT07-027, BT12-042, CC03-008, BT07-061, CC01-046, BT02-043/PRMO-014, BT11-068
  const exactBt10031Header = /^เทิร์นละครั้ง\s+สั่งใช้\s+เนรเทศ\s+การ์ด\s+Avatar\s+ของฝ่ายตรงข้าม\s*1\s*ใบ\s+ที่อยู่บน\s+Magic\s+Zone\s+ฝ่ายเรา\s*:\s*เลือกปฏิบัติ$/u.test(source);
  const exactBt10031Opt1 = /^1\)\s*สอดแนม\s*5\s*ใบ\s+สามารถนำ\s*["“]คุณเก่ง["”]\s*,\s*["“]ทนาย["”]\s*หรือ\s*["“]พี่หน่วง["”]\s+1\s*ใบ\s+จากที่\s*สอดแนม\s+ขึ้นมือ\s+การ์ดที่เหลือเรียงและนำไปไว้ใต้\s+Deck$/u.test(source);
  const exactBt10031Opt2 = /^2\)\s*เลือก\s+การ์ด\s+Avatar\s+ใน\s+นรกของฝ่ายตรงข้าม\s*1\s*ใบ\s+นำมาไว้บน\s+Magic\s+Zone\s+ฝ่ายเรา$/u.test(source);
  const exactBt07027Header = /^พอดี\s+จุติ\s*:\s*ผู้เล่นทุกคน\s+จั่วหรือทิ้งการ์ดบนมือ\s+จนมีมือเท่ากับ\s*5\s*ใบ\s+จากนั้น\s+แสดงการ์ดบนมือทั้งหมด\s+นำผลรวมของ\s+GEM\s+มารวมกัน\s+ผู้เล่นที่มี\s+GEM\s+น้อยกว่า\s+มีสิทธิ์\s+เลือกปฏิบัติ\s*1\s*อย่าง$/u.test(source);
  const exactBt07027Opt1 = /^1\)\s*นำการ์ด\s*2\s*ใบ\s+จากใต้\s+Deck\s+เรา\s+ขึ้นมือ$/u.test(source);
  const exactBt07027Opt2 = /^2\)\s*Avatar\s+บน\s+Avatar\s+Zone\s+ฝ่ายเราทุกใบ\s+ณ\s+ขณะนั้น\s+POWER\s*\+2$/u.test(source);
  const exactBt07027Opt3 = /^3\)\s*ควบคุม\s+Avatar\s+ฝ่ายตรงข้าม\s*1\s*ใบ\s+จนจบ\s+Draw\s+Phase\s+ถัดไปของเจ้าของ\s+Avatar\s+ใบนั้น$/u.test(source);
  const exactBt12042Juti = /^จุติ\s*:\s*สอดแนม\s*7\s*ใบ\s+นำ\s+หนึ่งเดียวเพื่อทุกอย่าง\s*1\s*ใบ\s+จากที่สอดแนม\s+มาสวมใส่ให้กับการ์ดใบนี้\s+โดยนับเป็นการใช้งาน\s*\{mod\}\s+การ์ดที่เหลือนำกลับเข้า\s+Deck\s+แล้วสับ$/u.test(source);
  const exactBt12042Kill = /^อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+ทำลาย\s+Avatar\s+ฝ่ายตรงข้ามจากการต่อสู้สำเร็จ\s+เนรเทศ\s+หนึ่งเดียวเพื่อทุกอย่าง\s+ที่การ์ดใบนี้สวมใส่อยู่\s*:\s*ทำดาเมจใส่\s+LIFE\s+Card\s+Zone\s+ฝ่ายตรงข้าม\s*3\s*ครั้ง$/u.test(source);
  const exactBt12042NoAtk = /^ต่อเนื่อง\s+เมื่อ\s+Avatar\s+ใบนี้\s+ไม่มี\s+หนึ่งเดียวเพื่อทุกอย่าง\s+สวมใส่อยู่\s+Avatar\s+ใบนี้ไม่สามารถโจมตีได้$/u.test(source);
  const exactCc03008EndMinus1 = /^อัตโนมัติ\s+ในช่วง\s+End\s+Phase\s+เรา\s*:\s*POWER\s+ของ\s+Avatar\s+นี้\s*-1$/u.test(source);
  const exactBt07061React = /^เมื่อ\s+Avatar\s*["“]พี่หน่วง["”]\s*จะถูกทำลาย\s+นำ\s*["“]ยานรายการ เถียงทันหน่วง["”]\s*จาก\s+Construct\s+Zone\s+ฝ่ายเรา\s+ลงนรก\s*:\s*นำ\s+Avatar\s*["“]พี่หน่วง["”]\s*ขึ้นมือแทนการถูกทำลาย$/u.test(source);
  const exactCc01046React = /^เลือก\s+Avatar\s+ที่กำลังต่อสู้\s*1\s*ใบ\s*:\s*ปรับ\s+POWER\s+ตั้งต้นของ\s+Avatar\s+ที่เลือก\s+ให้กลายเป็น\s*0\s+จนจบ\s+Battle\s+Phase$/u.test(source);
  const exactBt02043Rps = /^เป่ายิ้งฉุบกับฝ่ายตรงข้าม\s*:\s*ผู้ชนะ\s+เลือกทำลาย\s+Avatar\s+บนสนาม\s*1\s*ใบ$/u.test(source);
  const exactBt11068Transfer = /^เมื่อ\s+Avatar\s+ที่สวมใส่การ์ดใบนี้\s+ถูกนำออกจากสนาม\s+นำการ์ดใบนี้ไปสวมใส่ให้\s+Avatar\s+ใบอื่น$/u.test(source);
  const exactBt11068Scale = /^ทุกครั้งที่มีการเปลี่ยน\s+Avatar\s+ที่สวมใส่การ์ดใบนี้\s+ความสามารถ\s+POWER\s*\+1\s+จะถูกเพิ่มขึ้นอีก\s*1$/u.test(source);
  const hoanKrasaeInherent = exactBt10031Opt1 || exactBt10031Opt2 ||
    exactBt07027Opt1 || exactBt07027Opt2 || exactBt07027Opt3 ||
    exactBt12042Kill || exactBt12042NoAtk || exactCc03008EndMinus1 ||
    exactBt11068Transfer || exactBt11068Scale;
  const hoanKrasaeEffectHandled = exactBt10031Header || exactBt07027Header || exactBt12042Juti ||
    exactBt07061React || exactCc01046React || exactBt02043Rps;
  // God Deck ("# เทพ") Batch — PRMO-063, CC03-002, CC03-001, CC03-003, BT10-001, BT09-001, CC03-042 (+ PRMO-050 via exactCc01059)
  const exactPrmo063CostOnly = /^การ์ดใบนี้ใช้เป็น\s*Cost\s*การอัญเชิญได้เฉพาะ\s*Avatar\s*\{\s*[Ss]ymbol\s+[^}]+\}\s*เท่านั้น$/u.test(source);
  const exactPrmo063Buff = /^เมื่อการ์ดใบนี้ถูกใช้เป็น\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*["“]พระนารายณ์["”]\s*:\s*POWER\s*\+\s*3\s*ให้กับ\s*Avatar\s*ที่อัญเชิญ\s*จนจบเทิร์น$/u.test(source);
  const exactGodLinkHeader = /^\[Link\s+[^\]]+\]$/u.test(source);
  const exactCc03002Cont = /^ต่อเนื่อง\s+Avatar\s+ใบนี้ไม่ถูกทำลายจากความสามารถการ์ด$/u.test(source);
  const exactCc03001Juti = /^จุติ\s*:\s*อัญเชิญ\s+พระนารายณ์\s+ผู้คุ้มครอง\s+จากมือ\s+หรือ\s+Deck\s+ถ้าอัญเชิญจาก\s+Deck\s+ให้สับ\s+Deck\s+Avatar\s+ที่อัญเชิญจากความสามารถนี้จะไม่ถูกทำลายจากความสามารถการ์ดจนจบเทิร์น$/u.test(source);
  const exactCc03001Act = /^เทิร์นละครั้ง\s+สั่งใช้\s*:\s*ทำลายการ์ดบนสนาม\s*1\s*ใบ\s+จากนั้นสามารถเลือก\s+Avatar\s+ใบอื่น\s+บน\s+Avatar\s+Zone\s+เรา\s*1\s*ใบ\s+Avatar\s+ใบที่เลือก\s+Power\s*\+2\s+จนจบเทิร์น$/iu.test(source);
  const exactCc03003Field = /^เทิร์นละครั้ง\s+สั่งใช้\s+เนรเทศ\s+การ์ด\s*\{\s*[Ss]ymbol\s+เทพ\s*\}\s*ในนรกเรา\s*1\s*ใบ\s*:\s*สอดแนม\s*3\s*ใบ\s+นำ\s+Avatar\s*\{\s*[Ss]ymbol\s+เทพ\s*\}\s*จากที่สอดแนม\s*1\s*ใบ\s+ขึ้นมือ\s+จากนั้นสับ\s+Deck$/u.test(source);
  const exactCc03003Hell = /^สั่งใช้\s+ในนรก\s+ในช่วง\s+End\s+Phase\s+เรา\s+ถ้าในเทิร์นนี้มี\s+Avatar\s*\{\s*[Ss]ymbol\s+เทพ\s*\}\s*ของเราทำลาย\s+Avatar\s+อีกฝ่ายจากการต่อสู้\s+โดยการเนรเทศ\s+การ์ดใบนี้\s*:\s*เลือก\s+Avatar\s*\{\s*[Ss]ymbol\s+เทพ\s*\}\s*1\s*ใบ\s+ในนรกเรา\s+ที่ไม่ใช่\s+พระอินทร์\s+ผู้ช่วยเหลือ\s+และนำขึ้นมือ\s+หากการ์ดที่เลือกเป็น\s*\{only\}\s*ทิ้งการ์ดบนมือ\s*1\s*ใบ$/u.test(source);
  const exactBt10001Negate = /^เทิร์นละครั้ง\s+สั่งใช้\s+ในเทิร์นใครก็ได้\s+เมื่อฝ่ายตรงข้ามใช้ความสามารถของ\s+Avatar\s+หรือ\s+Magic\s+เซ่นไหว้\s+Avatar\s*\{\s*[Ss]ymbol\s+เทพ\s*\}\s*ใบอื่น\s*1\s*ใบ\s*:\s*ยกเลิกความสามารถการ์ดใบนั้น$/u.test(source);
  const exactBt09001Combined = /^สั่งใช้\s+เมื่อ\s+Avatar\s*["“]พระอิศวร["”]\s*บน\s+Avatar\s+Zone\s+ถูกทำลาย\s+และถูกส่งลงนรกเรา\s+อัญเชิญ\s+Avatar\s+ใบนี้จากมือลงบน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+เมื่อ\s+Avatar\s+ใบนี้\s+ถูกอัญเชิญมาด้วยความสามารถของตัวเอง\s*:\s*เลือก\s+Avatar\s*["“]พระอิศวร["”]\s*1\s*ใบ\s+ในนรกเรา\s+Avatar\s+ใบนี้\s+จะมี\s+POWER\s+ตั้งต้นเท่ากับครึ่งหนึ่งของ\s+POWER\s+ของ\s+Avatar\s+ใบที่เลือก\s+หากหารแล้วมีเศษ\s+ให้ป[ิั]ดลง\s+จากนั้น\s+เลือก\s+Avatar\s+ของฝ่ายตรงข้าม\s*1\s*ใบ\s+ลด\s+POWER\s+เท่ากับ\s+POWER\s+ของ\s+Avatar\s+ใบนี้$/u.test(source);
  const exactBt09001Line1 = /^สั่งใช้\s+เมื่อ\s+Avatar\s*["“]พระอิศวร["”]\s*บน\s+Avatar\s+Zone\s+ถูกทำลาย\s+และถูกส่งลงนรกเรา\s+อัญเชิญ\s+Avatar\s+ใบนี้จากมือลงบน\s+Avatar\s+Zone\s+ฝ่ายเรา$/u.test(source);
  const exactBt09001Line2 = /^เมื่อ\s+Avatar\s+ใบนี้\s+ถูกอัญเชิญมาด้วยความสามารถของตัวเอง\s*:\s*เลือก\s+Avatar\s*["“]พระอิศวร["”]\s*1\s*ใบ\s+ในนรกเรา\s+Avatar\s+ใบนี้\s+จะมี\s+POWER\s+ตั้งต้นเท่ากับครึ่งหนึ่งของ\s+POWER\s+ของ\s+Avatar\s+ใบที่เลือก\s+หากหารแล้วมีเศษ\s+ให้ป[ิั]ดลง\s+จากนั้น\s+เลือก\s+Avatar\s+ของฝ่ายตรงข้าม\s*1\s*ใบ\s+ลด\s+POWER\s+เท่ากับ\s+POWER\s+ของ\s+Avatar\s+ใบนี้$/u.test(source);
  const exactCc03042Exchange = /^แสดงการ์ด\s+Avatar\s+จากบนมือ\s*2\s*ใบ\s+นำการ์ดที่แสดง\s+กลับเข้า\s+Deck\s+จากนั้นสับ\s+Deck\s+จั่วการ์ด\s*3\s*ใบ$/u.test(source);
  const godDeckInherent = exactPrmo063CostOnly || exactPrmo063Buff || exactGodLinkHeader || exactCc03002Cont || exactBt09001Line2;
  const godDeckEffectHandled = exactCc03001Juti || exactCc03001Act || exactCc03003Field || exactCc03003Hell ||
    exactBt10001Negate || exactBt09001Combined || exactBt09001Line1 || exactCc03042Exchange;
  // Naga Deck ("# เจ้าเชื่อเรื่องพญานาคบ่") Batch — CC01-002, BT06-004, BT07-001, BT06-001, BT06-002, BT05-016, BT07-006, BT05-008, BT04-001-SCR
  const exactCc01002Replace = /^อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้จะถูกทำลายสามารถปรับ\s+POWER\s+ตั้งต้นของ\s+Avatar\s+ใบนี้ลดลงครึ่งหนึ่งแทนการถูกทำลาย\s+ความสามารถนี้\s+ใช้ได้เพียง\s*1\s*ครั้งต่อการอัญเชิญ$/u.test(source);
  const exactBt06004Act = /^เทิร์นละครั้ง\s+สั่งใช้\s*:\s*Avatar\s*["“]นาค["”]\s*ที่เป็น\s*[Ss]ymbol\s+(?:สัตว์มหัศจรรย์|สัตว์วิเศษ)\s+ใบอื่น\s+ทุกใบใน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+จะมี\s+POWER\s+เท่ากับ\s+POWER\s+ของ\s+Avatar\s+ใบนี้\s+จนจบเทิร์น$/u.test(source);
  const exactBt06004KillLife = /^อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+และทำลาย\s+Avatar\s+ฝ่ายตรงข้ามสำเร็จจากการต่อสู้\s*:\s*ฝ่ายตรงข้าม\s+หงาย\s+LIFE\s+Card\s*1\s*ใบ$/u.test(source);
  const exactBt07001Act = /^เทิร์นละครั้ง\s+สั่งใช้\s+หงาย\s+LIFE\s+Card\s+เรา\s+ใบบนสุด\s*:\s*สั่งใช้ผลความสามารถ\s+LIFE\s+Card\s+ใบนั้น\s+จนจบเทิร์น\s+หากความสามารถนั้นระบุว่า\s*["“]ใน\s+Main\s+Phase\s+ถัดไป["”]\s*ให้ทำความสามารถในเทิร์นนี้ทันที$/u.test(source);
  const exactBt06001BattleStart = /^อัตโนมัติ\s+ถ้า\s+Avatar\s+ใบนี้\s+POWER\s*7\s*หรือมากกว่าในช่วงเริ่ม\s+Battle\s+Phase\s*:\s*จะได้รับความสามารถดังต่อไปนี้จนจบเทิร์น\s*["“]เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+LIFE\s+Card\s+LIFE\s+Card\s+ที่ถูกหงายจากการโจมตีของ\s+Avatar\s+ใบนี้\s+ความสามารถจะไม่ทำงาน["”]?$/u.test(source);
  const exactBt06002BattleStart = /^อัตโนมัติ\s+ถ้า\s+Avatar\s+ใบนี้\s+POWER\s*7\s*หรือมากกว่าในช่วงเริ่ม\s+Battle\s+Phase\s*:\s*จะได้รับความสามารถดังต่อไปนี้จนจบเทิร์น\s*["“]เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+LIFE\s+Card\s+สำเร็จ\s+จะทำความเสียหายต่อ\s+LIFE\s+Card\s*2\s*ใบ["”]?$/u.test(source);
  const exactBt07006Buff = /^เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*["“]นาค["”]\s*ที่เป็น\s*(?:\{\s*[Ss]ymbol\s+(?:สัตว์วิเศษ|สัตว์มหัศจรรย์)\s*\}|[Ss]ymbol\s+(?:สัตว์วิเศษ|สัตว์มหัศจรรย์))\s*:\s*POWER\s*\+\s*3\s*ให้กับ\s*Avatar\s*ที่(?:ถูก)?อัญเชิญ\s*จนจบเทิร์น$/u.test(source);
  const exactBt07006SixGem = /^เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s+อนันต์\s+ราชาแห่งนาค\s+Avatar\s+ใบนี้จะถือว่ามี\s*6\s*GEM\s*สีแดง$/u.test(source);
  const exactBt05008Buff = /^เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*(?:เพื่อ|ในการ)อัญเชิญ\s*Avatar\s*สีแดง\s*:\s*POWER\s*\+\s*1\s*ให้กับ\s*Avatar\s*ที่(?:ถูก)?อัญเชิญ\s*จนจบเทิร์น$/u.test(source);
  const nagaDeckInherent = exactCc01002Replace || exactBt06004KillLife || exactBt06001BattleStart ||
    exactBt06002BattleStart || exactBt07006Buff || exactBt07006SixGem || exactBt05008Buff;
  const nagaDeckEffectHandled = exactBt06004Act || exactBt07001Act;
  // Knight Basuto ("# อัศวิน บาสซูโตะ บาสเชียงใหม่") Batch — RM01-014/BT05-015, BT05-004, BT05-014, RM01-006/BT06-006, BT05-064/RM01-051, BT06-058/RM01-055, BT08-059/RM01-057, BT08-060, BT10-057/PRMO-156
  const exactRm01014Cont = /^ต่อเนื่อง\s+POWER\s*\+\s*2\s+ในเทิร์นฝ่ายตรงข้าม$/u.test(source);
  const exactBt05004Summon = /^ถ้า\s+Avatar\s+ใบนี้\s+ถูกอัญเชิญ\s+ลง\s+Avatar\s+Zone\s+ด้วยความสามารถของ\s+Avatar\s*["“]อัศวินโต๊ะกลม["”]\s*ทำลายการ์ด\s*1\s*ใบ\s+บนสนามฝ่ายตรงข้าม$/u.test(source);
  const exactBt05004Cont = /^ต่อเนื่อง\s+ถ้าใน\s+Avatar\s+Zone\s+ฝ่ายเรามี\s*["“]อัศวินโต๊ะกลม["”]\s*ใบอื่น\s+Avatar\s+ใบนี้\s+ได้รับ\s+สามัคคี$/u.test(source);
  const exactBt05014Juti = /^จุติ\s+สอดแนม\s*2\s*ใบ\s*:\s*เลือก\s+Avatar\s*["“]อัศวินโต๊ะกลม["”]\s*1\s*ใบ\s+อัญเชิญลง\s+Avatar\s+Zone\s+ฝ่ายเรา\s+นำการ์ดที่เหลือกลับเข้า\s+Deck\s+แล้วสับ$/u.test(source);
  const exactBt05014Red = /^ถ้า\s+Avatar\s+ที่ถูกอัญเชิญด้วยความสามารถนี้\s+เป็น\s+Avatar\s+สีแดง\s+Avatar\s*["“]อัศวินโต๊ะกลม["”]\s*ทุกใบบน\s+Avatar\s+Zone\s+เรา\s+POWER\s*\+\s*1\s+จนจบเทิร์น$/u.test(source);
  const exactBt05014Blue = /^ถ้า\s+Avatar\s+ที่ถูกอัญเชิญด้วยความสามารถนี้\s+เป็น\s+Avatar\s+สีฟ้า\s+เราจั่วการ์ด\s*1\s*ใบ$/u.test(source);
  const exactRm01006Juti = /^จุติ\s+ส่ง\s+Modification\s*["“]ดาบศักดิ์สิทธิ์["”]\s*จาก\s+Deck\s+เรา\s*2\s*ใบ\s+ลงนรก\s*:\s*อัญเชิญ\s+Avatar\s*["“]อัศวินโต๊ะกลม["”]\s*1\s*ใบ\s+จาก\s+Deck\s+เรา\s+จากนั้นสับ\s+Deck\s+จนกว่าจะจบเทิร์นนี้\s+Avatar\s+ฝ่ายเราที่มีชื่อเดียวกันกับ\s+Avatar\s+ที่ถูกอัญเชิญด้วยความสามารถนี้จะไม่สามารถสั่งโจมตี\s+และใช้ความสามารถได้$/u.test(source);
  const exactBt05064Aura = /^Avatar\s+ที่สวมใส่การ์ดใบนี้\s+POWER\s*\+\s*1\s+เมื่อ\s+Avatar\s+ที่สวมใส่การ์ดใบนี้โจมตี\s+ฝ่ายตรงข้ามจะไม่สามารถสั่งใช้\s+โล่มนุษย์\s+ได้$/u.test(source);
  const exactBt06058Shield = /^Avatar\s+ที่สวมใส่การ์ดใบนี้\s+จะไม่ถูกทำลายด้วยผลของ\s+Magic\s+Card\s+ถ้าอยู่ในสภาพตื่น$/u.test(source);
  const exactBt08059BattleKill = /^เมื่อ\s+Avatar\s+ที่สวมใส่การ์ดใบนี้ทำลาย\s+Avatar\s+จากการต่อสู้\s+เลือก\s+Magic\s+Card\s+บนสนาม\s+ฝ่ายตรงข้าม\s*1\s*ใบ\s*:\s*ทำลายการ์ดใบนั้น$/u.test(source);
  const exactBt08059MordredKick = /^ถ้า\s+Avatar\s+ที่สวมใส่การ์ดใบนี้คือ\s*["“]มอเดรด["”]\s*จะได้รับ\s+เตะไข่$/u.test(source);
  const exactSacredSwordMillHellEquip = /^ถ้าในเทิร์นนี้\s+ยังไม่ได้ใช้\s+Modification\s+Magic\s+สามารถ\s*ธรณีสูบ\s*1\s*ใบ\s+และนำการ์ดใบนี้ที่อยู่ในนรก\s+ไปสวมใส่ให้\s*["“]อัศวินโต๊ะกลม["”]\s*ใน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+และนับว่าเป็นการใช้\s+Modification\s+Magic$/u.test(source);
  const exactBt08060Replace = /^เมื่อ\s+Avatar\s+ที่สวมใส่การ์ดใบนี้จะออกจาก\s+Avatar\s+Zone\s+ฝ่ายเรา\s+สามารถทำลายการ์ดใบนี้แทนได้$/u.test(source);
  const exactBt08060HellEquip = /^สั่งใช้\s+จากนรก\s+สามารถนำการ์ดใบนี้ที่อยู่ในนรก\s+ไปสวมใส่ให้\s+อาเธอร์\s+ราชาแห่งอัศวินโต๊ะกลม\s+ใน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+และนับว่าเป็นการใช้\s+Modification\s+Magic$/u.test(source);
  const exactBt10057Rule = /^ถ้าจะใช้การ์ดใบนี้จะต้องใช้เป็นใบแรกสุดของ\s+Main\s+Phase\s+เท่านั้น$/u.test(source);
  const exactBt10057Effect = /^จั่วการ์ด\s*3\s*ใบ\s+จากนั้น\s+ผู้ใช้ได้รับ\s*\{red\s*["“]ไม่สามารถนำการ์ดจากใน\s+Deck\s+ขึ้นมือด้วยความสามารถของ\s+Avatar\s*,\s*Magic\s+และ\s+Construct\s+และใน\s+Draw\s+Phase\s+ถัดไปของเรา\s+เราจะไม่ได้จั่วการ์ด["”]\s*\}\s*จนจบเทิร์นถัดไปของเรา$/u.test(source);
  const knightDeckInherent = exactBt05014Red || exactBt05014Blue || exactBt05064Aura || exactBt06058Shield ||
    exactBt08059BattleKill || exactBt08059MordredKick || exactBt08060Replace || exactBt10057Rule;
  const knightDeckEffectHandled = exactBt05004Summon || exactBt05014Juti || exactRm01006Juti ||
    exactSacredSwordMillHellEquip || exactBt08060HellEquip || exactBt10057Effect;
  const exactBt01020ShrineJuti = /^จุติ(?:\s*\([^)]*\))?\s*:\s*อัญเชิญ\s+Avatar\s*\{\s*symbol\s+ผี\s*\}\s*จากใน\s*Deck\s*1\s*ใบ\s*ลง\s*Avatar\s*Zone\s*ฝ่ายเรา(?:\s*จากนั้นสับ\s*Deck)?$/iu.test(source);
  const exactBt01020Cont = /^ต่อเนื่อง\s+(?:ตราบเท่าที่มี|เมื่อมี)การ์ด\s*Avatar\s*\{\s*symbol\s+ผี\s*\}\s*ใบอื่นบน\s*Avatar\s*Zone\s*ฝ่ายเรา\s*อีกฝ่ายจะไม่สามารถเลือก\s*Avatar\s*["“]ศาลพระภูมิ["”]\s*เป็นเป้าหมาย(?:การ)?โจมตีได้$/iu.test(source);
  const exactBt02056Axe = /^Avatar\s+ที่สวมใส่การ์ดใบนี้\s+POWER\s*\+\s*2\s+และ\s+ความสามารถของ\s+Avatar\s+ที่สวมใส่การ์ดใบนี้ที่มีอยู่ทั้งหมดจะไร้ผล$/u.test(source);
  const exactBt03044PeeShrine = /^(?:สามารถใช้การ์ดใบนี้ได้)?เมื่อ\s+Avatar\s+Zone\s+ฝ่ายเรามี\s+Avatar\s*\{\s*symbol\s+(?:คน|มนุษย์)\s*\}\s*ที่มี(?:ค่า)?\s*Cost\s*(?:เป็น\s*3\s*หรือ\s*มากกว่า|ตั้งแต่\s*3\s*ขึ้นไป)(?:\s*เท่านั้น)?\s*:\s*อัญเชิญ(?:แบบ)?\s*จุติ\s+Avatar\s*(?:\{\s*symbol\s+ผี\s*\}\s*(?:ค่า)?\s*Cost\s*ไม่เกิน\s*4|Cost\s*ไม่เกิน\s*4\s*ที่เป็น\s*\{\s*symbol\s+ผี\s*\}\s*1\s*ใบ)\s*จาก\s*Deck\s*เรา\s*ลงบน\s*Avatar\s*Zone\s*ฝ่ายเรา\s*หลังจากนั้นสับ\s*Deck$/iu.test(source);
  const exactBt05001Exact = /^พอดี\s*\([^)]*ทิ้ง\s*Gem\s*พอดีกับ\s*Cost\s*เท่านั้น\)$/iu.test(source);
  const exactBt05001Replace = /^สั่งใช้\s+เมื่อ\s+Avatar\s+ใบนี้จะถูกทำลาย\s+ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*:\s*การ์ดใบนี้จะไม่ถูกทำลาย$/u.test(source);
  const exactCc01007Juti = /^จุติ\s*:\s*นำ\s+Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*จากในนรกอย่างละ\s*1\s*ใบ\s*มาสวมใส่ให้\s+Avatar\s+ใบนี้$/u.test(source);
  const exactCc01007EvolveLine1 = /^หลังจบการต่อสู้ที่\s*Avatar\s*ใบนี้สั่งโจมตี\s*นำ\s*Avatar\s*ใบนี้\s*ที่มี\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*สวมใส่อยู่\s*ส่งลงนรก\s*:?(?:\s*อัญเชิญ\s+จุติ\s+วีรบุรุษปากซอย[\s\S]*)?$/u.test(source);
  const exactCc01007EvolveLine2 = /^อัญเชิญ\s+จุติ\s+วีรบุรุษปากซอย\s+จากบนมือ\s+หรือ\s+Deck\s*1\s*ใบ\s*ลง\s*Avatar\s*Zone\s*ฝ่ายเรา\s*หากอัญเชิญจาก\s*Deck\s*ให้สับ\s*Deck$/u.test(source);
  const exactCc01014Act = /^เทิร์นละครั้ง\s+สั่งใช้\s*:\s*สามารถนำ\s+Avatar\s+ใบนี้ที่อยู่ใน\s+Avatar\s+Zone\s+ไปสวมใส่ให้\s+Avatar\s*1\s*ใบ\s*บนสนามฝ่ายเรา$/u.test(source);
  const exactCc01014Buff = /^Avatar\s+ใบที่สวมใส่การ์ดใบนี้\s+จะถูกเปลี่ยน\s+Symbol\s+เป็น\s*\{\s*Symbol\s+ผี\s*\}\s*POWER\s*ของ\s*Avatar\s*ที่สวมใส่\s*POWER\s*\+\s*3$/iu.test(source);
  const exactCc01014Transfer = /^เมื่อ\s+Avatar\s+ที่สวมใส่ถูกทำลาย\s+นำการ์ดใบนี้ไปสวมใส่ให้\s+Avatar\s+ใบอื่นของฝ่ายเราแทน$/u.test(source);
  const exactPrmo059Beam = /^ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*:\s*ทำลาย\s+Avatar\s+บนสนามฝ่ายตรงข้าม\s*1\s*ใบ$/u.test(source);
  const exactSd02016VeryFatMan = /^ส่ง\s+Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*อย่างละ\s*1\s*ใบ\s*จากบนมือเรา\s*และ\s*,\s*หรือ\s*บนสนามเราลงนรก\s*:\s*ทำลาย\s+Avatar\s+ทุกใบบนสนามฝ่ายตรงข้าม$/u.test(source);
  const exactSd02020Land = /^POWER\s*\+\s*2\s*ให้\s*Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*ที่สั่งโจมตีจนจบการต่อสู้นั้น$/u.test(source);
  const exactSd07019Land = /^หากบน\s+Avatar\s+Zone\s+ฝ่ายเรามี\s+Avatar\s+4\s*สี\s*ขึ้นไป\s+Avatar\s+ทุกใบบน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+POWER\s*\+\s*2$/u.test(source);
  // Hero Mouth Kui/Nai/Hall ("# วีรบุรุษปากซอย กุ่ย,นาย,ฮอล") Batch — BT09-012/013/014, BT12-007/020/038, CC02-026/BT02-014, ODY1-026/SD02-004
  const exactBt09012Juti = /^พอดี\s+จุติ\s*:\s*สอดแนม\s*7\s*ใบ\s+เลือกการ์ด\s+Avatar\s*["“]วีรบุรุษ["”]\s*ที่มี\s+Cost\s*6\s+1\s*ใบ\s+จากที่\s+สอดแนม\s+และนำขึ้นมือ\s+การ์ดที่เหลือ\s+นำกลับเข้า\s+Deck\s+แล้วสับ$/u.test(source);
  const exactBt09013Juti = /^พอดี\s+จุติ\s*:\s*นำการ์ด\s+Avatar\s*["“]วีรบุรุษ["”]\s*ที่มี\s+Cost\s*6\s+1\s*ใบ\s+จากใน\s+นรก\s+นำกลับเข้า\s+Deck\s+แล้วสับ\s+จากนั้น\s+จั่วการ์ด\s*1\s*ใบ$/u.test(source);
  const exactBt09014Juti = /^พอดี\s+จุติ\s*:\s*อัญเชิญ\s+Avatar\s*["“]กุ่ย["”]\s*หรือ\s*["“]ฮอล["”]\s*1\s*ใบ\s+จากนรกฝ่ายเราลงบน\s+Avatar\s+Zone\s+ฝ่ายเรา$/u.test(source);
  const exactBt12007Cost = /^ถ้าเรามี\s+Avatar\s*["“](?:กุ่ย|ฮอล)["”]\s*อยู่บนสนาม\s+ค่า\s+Cost\s+ของการ์ดใบนี้บนมือ\s*-\s*1$/u.test(source);
  const exactBt12020Auto = /^อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+หรือ\s+ใช้ความสามารถ\s+สามัคคี\s+และบน\s+Avatar\s+Zone\s+เรามี\s*["“]กุ่ย["”]\s*หรือ\s*["“]นาย["”]\s*:\s*Avatar\s+ใบนี้\s+POWER\s*\+\s*2\s+จนจบเทิร์น$/u.test(source);
  const exactBt12038Cont = /^ต่อเนื่อง\s+ถ้าบน\s+Avatar\s+Zone\s+เรามี\s*["“](?:ฮอล|นาย)["”]\s+Avatar\s+ใบนี้ได้รับ\s+(?:โล่มนุษย์|POWER\s*\+\s*2)$/u.test(source);
  const exactSunnyAura = /^(?:ต่อเนื่อง\s+Avatar\s*["“]กุ่ย["”]\s*["“]ฮอล["”]\s*["“]นาย["”]\s*บน\s+Avatar\s+Zone\s+ฝ่ายเรา\s+POWER\s*\+\s*1|ตราบเท่า\s+ตราบเท่าที่\s+Avatar\s+ใบนี้อยู่บน\s+Avatar\s+Zone\s+เพิ่ม\s+POWER\s+1\s+ให้กับ\s+Avatar\s*["“]กุ่ย["”]\s*["“]ฮอล["”]\s*["“]นาย["”]\s*ทุกใบบน\s+Avatar\s+Zone\s+ฝ่ายเรา)$/u.test(source);
  const exactOdy1026Juti = /^จุติ(?:\s*\([^)]*\))?\s*:\s*นำการ์ดชื่อ\s*["“]กุ่ย["”]\s*,?\s*["“]ฮอล["”]\s*หรือ\s*["“]นาย["”]\s*(?:ได้)?สูงสุด\s*3\s*ใบ\s+จากนรก(?:เรา)?\s*(?:กลับ)?เข้า\s+Deck\s+หลังจากนั้นสับ\s+Deck\s+แล้วจั่วการ์ด\s*1\s*ใบ$/u.test(source);
  const kuiNaiHallInherent = exactBt01020Cont || exactBt02056Axe || exactBt05001Exact || exactBt05001Replace ||
    exactCc01007EvolveLine1 || exactCc01007EvolveLine2 || exactCc01014Buff || exactCc01014Transfer || exactSd02020Land ||
    exactBt12007Cost || exactBt12020Auto;
  const kuiNaiHallEffectHandled = exactBt01020ShrineJuti || exactBt03044PeeShrine || exactCc01007Juti ||
    exactCc01014Act || exactPrmo059Beam || exactSd02016VeryFatMan ||
    exactBt09012Juti || exactBt09013Juti || exactBt09014Juti || exactOdy1026Juti;
  const natInherent = exactKd04005 || exactKd04014 || exactKd04015 ||
    exactCc01045Body || exactCc01045ChoiceHeader || exactCc01045Opt1 || exactCc01045Opt2 || exactCc01045Tie ||
    exactKd04001Opt1 || exactKd04001Opt2 || exactKd04012ScoutMill ||
    exactBt11064NatGrant || exactBt11064SirNatGrant || exactCc02011Opt1 || exactCc02011Opt2 || exactCc02011RuleText || exactPrmo129 || starterInherent || hoanKrasaeInherent || godDeckInherent || nagaDeckInherent || knightDeckInherent || kuiNaiHallInherent;
  const natEffectHandled = exactBt01040 || exactSirNatJuti || exactBt08010BattlePurple || exactBt09026 ||
    exactBt11002 || exactBt11003Negate || exactBt11018 || exactBt11019HellEquip || exactBt11019BattlePurple ||
    exactBt11024 || exactBt11033Scout || exactBt11057 || exactCc02011Header || exactSd06014 ||
    exactRm01011Juti || exactRm01011ModScout || exactCc03049Equip || exactCc03049AttackWake ||
    exactKd04017 || exactKd04004Any || exactKd04004Attack || exactCc03004Hand || exactCc03004Battle ||
    exactCc01045Header || exactKd04001Header || exactKd04012Cast || exactKd04012HellAct || starterEffectHandled || hoanKrasaeEffectHandled || godDeckEffectHandled || nagaDeckEffectHandled || knightDeckEffectHandled || kuiNaiHallEffectHandled;
  const rraiwaInherent = exactBt04001 || exactBt05065NoReact || exactBt05065Wake || exactBt06014Capture ||
    exactCc02042Place || exactCc02042Wait || exactKd01015Header || exactKd01015Opt1 || exactKd01015Opt2 || natInherent;
  const rraiwaEffectHandled = Boolean(exactBt04041) || exactBt06014LastWords || exactBt06016 || exactBt06066 ||
    exactBt09018 || exactBt09020Hand || exactBt09020Juti || exactBt09061 || exactBt09062 || exactCc01059 ||
    exactCc02042Scout || exactCc02042Activate || exactKd01015Exec || exactKd03017 || exactKd04020 || exactKd02022 || exactKd02023 ||
    natEffectHandled;

  const recognizedInherentRule = rraiwaInherent ||
    /ไม่ถูกทำลายจากการต่อสู้จาก Avatar ที่ POWER น้อยกว่า \d+/.test(source) && /ไม่ถูกทำลายจากความสามารถของ Magic Card/.test(source) ||
    /ไม่สามารถถูกเปลี่ยนการควบคุมได้/.test(source) && /ต่อเนื่อง/.test(source) ||
    /Cost ของการ์ดใบนี้จะเท่ากับ 0/.test(source) ||
    /ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar/.test(source) ||
    /^-\s*ถ้า Avatar ที่\s*อัญเชิญ\s*เป็น\s*\{\s*[Ss]ymbol\s+[^}]+\}\s*ได้รับ\s*(สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง)\s*$/u.test(source) ||
    /^การ์ดใบนี้สามารถใช้ได้แม้ว่าในเทิร์นนี้เราใช้\s*การ์ด\s*\{react\}\s*ไปแล้ว$/u.test(source) ||
    /^เลือกปฏิบัติ$/.test(source) ||
    /^สามารถใช้การ์ดใบนี้ในเทิร์นฝ่ายตรงข้าม\s*หรือใน Battle Phase เราได้โดยถือว่าเป็นการใช้\s*\{react\}$/u.test(source) ||
    /^2\)\s*ทำลาย\s*การ์ด\s*1\s*ใบ\s*บน Land Magic Zone$/u.test(source) ||
    /ต่อเนื่อง\s+ถ้าเรามี\s*"[^"]+"\s*อยู่บน Avatar Zone ฝ่ายเรา\s*และ\s*ใน Magic Zone ฝ่ายเรา\s*มี Avatar ของฝ่ายตรงข้ามอยู่\s*:\s*ในช่วง End Phase เรา\s*จั่วการ์ด\s*1\s*ใบ/.test(source) ||
    // BT10-045 นักข่าวสาว เดย์วัน continuous top-deck reveal + conditional attack-target immunity:
    /ต่อเนื่อง\s+ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*"ตำรวจ"\s*การ์ดใบบนสุดของ\s*Deck\s*ฝ่ายตรงข้าม\s*จะถูกหงายหน้า\s*และ\s*Avatar\s*ใบนี้จะไม่สามารถถูกโจมตี/.test(source) ||
    // Construct continuous board rules enforced directly by combatKeywords / continuousEffects / effectResolver:
    /ต่อเนื่อง\s+ตราบเท่าที่\s*Construct\s*ใบนี้\s*อยู่บน\s*Construct Zone\s*ฝ่ายตรงข้ามไม่สามารถโจมตี\s*LIFE Card\s*เราได้/.test(source) ||
    /ต่อเนื่อง\s+ผู้เล่นฝ่ายตรงข้ามไม่สามารถใช้\s*ความสามารถ\s*สามัคคี\s*ได้/.test(source) ||
    /ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*Avatar\s*ที่มี\s*["“][^"”]+["”]\s*อยู่ใน\s*Text Box\s*การ์ดใบนี้ไม่สามารถถูกทำลาย\s*ด้วยความสามารถของการ์ด/.test(source) ||
    /ต่อเนื่อง\s+Construct\s*ใบนี้จะถูกทำลายได้จากการถูกโจมตีเท่านั้น/.test(source) ||
    /ต่อเนื่อง\s+ถ้ามี\s*Avatar\s*["“]จอมเวทย์["”]\s*บน\s*Avatar Zone\s*เรา\s*ฝ่ายตรงข้ามจะไม่สามารถเลือก\s*Construct/.test(source) ||
    /ต่อเนื่อง\s+ถ้า\s*LIFE Card\s*เราหงายเยอะกว่าฝ่ายตรงข้าม\s*การ์ดใบนี้จะไม่ตกเป็นเป้าการโจมตี/.test(source) ||
    /ต่อเนื่อง\s+ตราบเท่าที่การ์ดใบนี้อยู่บน\s*Construct Zone\s*ฝ่ายเรา\s*ความสามารถ\s*สอดแนม\s*ของ\s*Construct\s*ฝ่ายเรา\s*เพิ่มขึ้น\s*\d+\s*ใบ/.test(source) ||
    /เมื่อการ์ดใบนี้ถูกทำลาย\s*ส่ง\s*Avatar\s*ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*ลงนรก/.test(source);
  const keywords = KEYWORDS.filter(keyword => source.includes(keyword));
  const quotedReferences = [...split.effectText.matchAll(/"([^\"]+)"/g)].map(match => createNameReference(match[1], true));
  const exactNameReferences = [...split.effectText.matchAll(/ชื่อ\s+([^\"“”{},:()]+?)(?=\s+(?:\d+\s*ใบ|จาก|บน|ได้|เท่านั้น)|[,.:：]|$)/g)].map(match => createNameReference(match[1].trim(), false));
  const effectText = split.effectText.replace(/ความสามารถนี้\s*ถือเป็นการใช้\s+(?:Normal|Modification|React|Land)\s+Magic|โดยถือว่าเป็นการใช้\s+(?:Normal|Modification|React|Land)\s+Magic/gi, '').trim();
  const standaloneKeywordDefinition = keywords.some(keyword => ['สามัคคี', 'โล่มนุษย์', 'เตะไข่', 'ลูกฮึด', 'แทงหลัง', 'คู่หู'].includes(keyword)) &&
    !split.costText && !split.separator && /^\s*["“\[]?\s*(?:สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง|คู่หู)(?:[\s,]+(?:สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง|คู่หู))*\s*["”\]]?(?:\s*\([^)]*\)|\s*[-–:]\s*[^\n]+)?\s*$/.test(effectText);
  const timing: CardTextTiming = exactEndPhaseBuff || standaloneKeywordDefinition ? {}
    : (exactBt04001 || exactBt06014Capture || exactBt12042Kill || exactCc01002Replace || exactBt06004KillLife || exactBt08059BattleKill || exactBt08060Replace || exactBt05001Replace || exactCc01007EvolveLine1 || exactCc01014Transfer || exactSd02020Land || exactBt12020Auto) ? { mode: 'AUTOMATIC' }
    : (exactBt06001BattleStart || exactBt06002BattleStart) ? { mode: 'AUTOMATIC', phase: 'BATTLE' }
    : exactCc03008EndMinus1 ? { mode: 'AUTOMATIC', phase: 'END' }
    : (exactBt12042NoAtk || exactRm01014Cont || exactBt05004Cont || exactBt05064Aura || exactBt06058Shield || exactBt08059MordredKick || exactBt01020Cont || exactBt02056Axe || exactCc01014Buff || exactSd07019Land || exactBt12007Cost || exactBt12038Cont || exactSunnyAura) ? { mode: 'CONTINUOUS' }
    : (exactBt05065NoReact || exactBt05065Wake || exactCc02042Place || exactCc02042Wait || exactKd01015Header || exactKd01015Opt1 || exactKd01015Opt2 || (natInherent && !exactCc03020Cont && !exactColorAttackProtect && !exactBt09028RedAttack && !exactBt10038Header && !exactBt10038MagicImmune && !exactBt06022Header && !exactBt06022Pow && !exactBt06022Life && !exactBt06022NoReact && !exactBt12014Cont && !exactBt12014Replace && !exactBt12068BattleHell && !exactBt12068ImmuneHell && !exactBt12068ReturnDeck && !exactBt10042Cont && !exactBt11070Header && !exactBt11070Tier1 && !exactBt11070Tier2 && !exactBt11070Tier3 && !exactCc03021Cont && !exactPrmo140Cont && !exactCc03002Cont && !exactBt05064Aura && !exactBt06058Shield && !exactBt08059BattleKill && !exactBt08059MordredKick && !exactBt08060Replace && !exactBt01020Cont && !exactBt02056Axe && !exactBt05001Replace && !exactCc01007EvolveLine1 && !exactCc01014Buff && !exactCc01014Transfer && !exactSd02020Land && !exactBt12007Cost && !exactBt12020Auto) || exactBt11057 || exactBt10021Opt1 || exactBt10021Opt2 || exactBt10021ShuffleTail || exactBt07058Gate || exactCc01050Opt1 || exactCc01050Opt2) ? {}
    : (exactCc03020Cont || exactColorAttackProtect || exactBt10038Header || exactBt10038MagicImmune || exactBt06022Header || exactBt06022Pow || exactBt12014Cont || exactBt12068ImmuneHell || exactBt10042Cont || exactBt11070Header || exactBt11070Tier1 || exactBt11070Tier2 || exactBt11070Tier3 || exactCc03021Cont || exactPrmo140Cont || exactCc03002Cont) ? { mode: 'CONTINUOUS' }
    : (exactBt09028RedAttack || exactBt06022Life || exactBt06022NoReact || exactBt12014Replace || exactBt12068BattleHell || exactBt12068ReturnDeck) ? { mode: 'AUTOMATIC' }
    : exactBt12065 ? { event: 'AVATAR_TARGETED' }
    : exactBt09032Hand ? { mode: 'ACTIVATED', event: 'AVATAR_SUMMONED', actorRelation: 'OPPONENT' }
    : (exactBt09032Wipe || exactBt05004Summon) ? { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' }
    : (exactRm01021Hand || exactCc03004Hand || exactBt09001Combined || exactBt09001Line1) ? { mode: 'ACTIVATED', event: 'AVATAR_DESTROYED' }
    : (exactBt06014LastWords || exactBt09018 || exactBt11020 || exactCc03019LastWords || exactMangoLastWords) ? { event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' }
    : (exactBt09020Juti || exactSirNatJuti || exactBt11033Scout || exactCc02011Header || exactKd02003 || exactKd02005 || exactBt11021) ? { event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' }
    : exactBt08039Auto ? { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' }
    : (exactBt02012 || exactCc03019Juti || exactCc03020Juti || exactBt12017Header || exactBt10040Juti || exactBt12046Juti || exactPrmo140Juti || exactPrmo153Juti || exactBt10013Juti || exactRm01011Juti || exactBt07027Header || exactBt12042Juti || exactCc03001Juti || exactBt05014Juti || exactRm01006Juti || exactBt01020ShrineJuti || exactCc01007Juti || exactBt09012Juti || exactBt09013Juti || exactBt09014Juti || exactOdy1026Juti) ? { event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE', requiresPaidCost: true, ...((exactBt07027Header || exactBt09012Juti || exactBt09013Juti || exactBt09014Juti) ? { requiresExactGemPaid: true } : {}) }
    : exactRm01011ModScout ? { frequency: 'ONCE_PER_TURN', mode: 'AUTOMATIC', event: 'MAGIC_PLAYED' }
    : exactCc03049Equip ? { mode: 'AUTOMATIC', event: 'MAGIC_PLAYED', eventSubject: 'SOURCE' }
    : (exactBt01040 || exactBt07061React) ? { event: 'AVATAR_WOULD_BE_DESTROYED' }
    : exactBt01042 ? { event: 'AVATAR_DESTROYED_IN_BATTLE', actorRelation: 'SELF' }
    : (exactSd06014 || exactBt11060) ? { event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' }
    : (exactBt08010BattlePurple || exactBt11019BattlePurple) ? { mode: 'AUTOMATIC', event: 'COMBAT_STARTED', eventSubject: 'SOURCE' }
    : (exactBt11018 || exactBt07035 || exactBt10038Banish || exactSl02003) ? { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' }
    : (exactBt11022 || exactBt12047Attack) ? { frequency: 'ONCE_PER_TURN', mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' }
    : (exactBt10003UniteBuff || exactBt10013UniteSummon || exactBt10047UniteWake) ? { mode: 'AUTOMATIC', event: 'UNITE_APPLIED', eventSubject: 'SOURCE' }
    : exactKd02006 ? { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE_OR_TARGET' }
    : (exactBt08010Cont || exactBt11003Cont || exactBt11033Name) ? { mode: 'CONTINUOUS' }
    : (exactBt11003Negate || exactBt02006RichMan || exactBt10001Negate) ? { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED', event: 'ABILITY_USED', actorRelation: 'OPPONENT' }
    : exactBt11024 ? { mode: 'ACTIVATED', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' }
    : exactCc03003Hell ? { mode: 'ACTIVATED', phase: 'END' }
    : (exactBt11019HellEquip || exactSacredSwordMillHellEquip || exactBt08060HellEquip || exactKd02001Hand || exactVirusDarkSummon || exactBt09030 || exactBt06022HellSummon || exactPrmo114 || exactBt06023 || exactBt12016 || exactCc03021Hand || exactPrmo140MagicZone || exactBt03057ExpensiveKingdom || exactKd04012HellAct) ? { mode: 'ACTIVATED' }
    : (exactBt09062 || exactCc03004Battle) ? { mode: 'AUTOMATIC', phase: 'BATTLE' }
    : exactBt11056Win ? { mode: 'AUTOMATIC', event: 'PHASE_STARTED', actorRelation: 'SELF', phase: 'DRAW' }
    : exactBt10041End ? { mode: 'AUTOMATIC', event: 'PHASE_STARTED', actorRelation: 'SELF', phase: 'END' }
    : (exactBt09061 || exactKd03017 || exactKd04020 || exactBt09050Win || exactKd04004Any || exactKd04004Attack) ? { mode: 'AUTOMATIC' }
    : (exactBt09020Hand || exactCc02042Activate) ? { mode: 'ACTIVATED' }
    : (exactBt06016 || exactBt06066 || exactCc01059 || exactBt09026 || exactBt11002 || exactBt07028 || exactKd02001Wipe || exactKd02002 || exactKd02020 || exactBt11069 || exactBt09031Act || exactBt08039Act || exactCc01019Act || exactBt07034 || exactCc02002 || exactBt10021Header || exactCc02035 || exactBt11070Tier4 || exactCc01050Header || exactPrmo140Act || exactBt10003ModalHeader || exactBt10032HellSummon || exactCc03049AttackWake || exactKd04017 || exactKd04001Header || exactBt10031Header || exactCc03001Act || exactCc03003Field || exactBt06004Act || exactBt07001Act || exactCc01014Act) ? { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' }
    : (exactKd02014 || exactBt11059 || exactBt06049 || exactBt05059 || exactSuperAirPlane || exactCc03044 || exactBt07058Effect || exactBt12056 || exactBt10063React || exactCc01045Header || exactKd04012Cast || exactCc01046React || exactBt02043Rps || exactCc03042Exchange || exactBt10057Effect || exactBt03044PeeShrine || exactPrmo059Beam || exactSd02016VeryFatMan) ? {}
    : (exactKd02022 || exactKd02023 || exactBt05074 || exactSd07022) ? { event: 'PHASE_STARTED', actorRelation: 'SELF', phase: 'MAIN' }
    : parseTiming(source);
  if (exactBt06066) {
    conditions.push({ kind: 'avatar_name', controller: 'self', name: createNameReference('มนุษย์ดาว R18', true) });
  }
  if (exactBt07058Effect) {
    conditions.push({ kind: 'avatar_name', controller: 'self', name: createNameReference('แบงค์', true) });
  }
  const modificationAura = exactBt04056 || (/Avatar[^\n]*สวมใส่การ์ดใบนี้[^\n]*(?:POWER\s*[+-]\s*\d+|เปลี่ยน\s*Symbol)/i.test(source) &&
    /Modification|POWER|Symbol/i.test(source));
  const exactAura = source === 'Avatar เผ่าแมลง สัตว์ รัททาทุย และมนุษย์ POWER +1' ||
    source === 'Avatar "นาค" ที่เป็น Symbol สัตว์มหัศจรรย์ POWER +1' ||
    source === 'Avatar ที่มี Cost 2 หรือน้อยกว่า ทุกใบใน Avatar Zone ฝ่ายเราได้รับ สามัคคี' ||
    /^แต่ถ้าเป็น\s*["“][^"”]+["”]\s*POWER\s*\+\s*\d+\s*แทน$/.test(source);
  // A printed static Symbol aura with no timing keyword (e.g. Asgard's Land Magic)
  // is continuous for as long as its source stays on its field zone.
  const staticSymbolAura = !split.costText && !timing.mode && !timing.event && !timing.frequency &&
    /เปลี่ยน\s*Symbol\s+ของ\s+Avatar\s+ทุกใบ/.test(source) && parseContinuousPowerEffects(source).length > 0;
  const continuousAura = exactAura || staticSymbolAura || exactBt08010Cont || exactBt11003Cont || exactBt11033Name || exactRm01014Cont || exactBt05004Cont || exactSd07019Land || exactBt12038Cont || exactSunnyAura || ((timing.mode === 'CONTINUOUS' || modificationAura) &&
    (parseContinuousPowerEffects(source).length > 0 || modificationAura));
  const equipRestriction = parseEquipRestriction(source);
  const attachedPowerMatch = source.match(/^Avatar\s+ที่สวมใส่การ์ดใบนี้\s+POWER\s*([+-])\s*(\d+)$/u);
  const attachedPowerModifier = attachedPowerMatch
    ? Number(attachedPowerMatch[2]) * (attachedPowerMatch[1] === '-' ? -1 : 1)
    : undefined;
  const attachedEndPhaseReady = source === 'Avatar ที่สวมใส่การ์ดใบนี้จะกลับมาเป็นสภาพตื่น ตอน End Phase';
  const partnerName = source.match(/คู่หู\s*[-–:]\s*([^\n(]+)/)?.[1]?.replace(/\]/g, '').replace(/\s+/g, ' ').trim();
  const keywordSpecs: CardTextKeywordSpec[] = keywords.map(keyword => {
    if (['สามัคคี', 'โล่มนุษย์', 'เตะไข่', 'ลูกฮึด', 'แทงหลัง', 'คู่หู'].includes(keyword)) {
      return { keyword, kind: 'COMBAT_KEYWORD', ...(keyword === 'คู่หู' && partnerName ? { partnerName } : {}) };
    }
    if (keyword === 'เทิร์นละครั้ง') return { keyword, kind: 'ONCE_PER_TURN' };
    if (keyword === 'ต่อเนื่อง') return { keyword, kind: 'CONTINUOUS' };
    if (keyword === 'สั่งใช้' && timing.mode === 'ACTIVATED') return { keyword, kind: 'ACTIVATED', ...(timing.event ? { event: timing.event } : {}) };
    if (recognizedInherentRule && keyword === 'สั่งใช้') return { keyword, kind: 'INHERENT_RULE' };
    if (keyword === 'อัตโนมัติ' || keyword === 'สั่งใช้' || ['จุติ', 'คำสั่งเสีย', 'พอดี'].includes(keyword) || timing.event) {
      return { keyword, kind: 'TRIGGER', ...(timing.event ? { event: timing.event } : {}) };
    }
    return { keyword, kind: 'INHERENT_RULE' };
  });
  const cost = ((rraiwaEffectHandled && !exactCc01059) || exactCc01050Opt1 || exactBt12042Kill || nagaDeckInherent || knightDeckInherent || kuiNaiHallInherent) ? undefined : (split.costText ? parseCost(split.costText) : undefined);
  const effects: CardTextEffect[] = [];
  const unresolved: string[] = [];
  const selfPresenceCondition = /ตราบเท่า(?:ที่)?\s*(?:Avatar\s+|Construct\s+|การ์ด)?(?:ใบนี้|ตัวนี้)?\s*อยู่บน\s*(?:Avatar|Construct)\s*Zone/.test(source);
  const attachedNameCondition = /ถ้า\s+Avatar\s+ที่สวมใส่การ์ดใบนี้(?:คือ|ชื่อ)\s*["“][^"”]+["”]\s*POWER\s*[+-]\s*\d+\s*แทน/u.test(source);
  const supportedConstructContinuousCondition =
    /ตราบเท่าที่\s*Avatar Zone\s*เรา\s*มี\s*["“][^"”]+["”]\s*หรือ\s*["“][^"”]+["”]\s*\d+\s*ใบ\s*ขึ้นไป/.test(source) ||
    /ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*วอเตอร์แมน\s*การ์ดใบนี้จะไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้/.test(source) ||
    /^แต่ถ้าเป็น\s*["“][^"”]+["”]\s*POWER\s*\+\s*\d+\s*แทน$/.test(source) ||
    exactSd07019Land || exactBt12038Cont || exactSunnyAura;
  if (continuousAura && /ถ้า|หาก|ตราบเท่าที่/.test(source) && !selfPresenceCondition && !attachedNameCondition &&
    !hasAllyNamedAuraCondition(source) && !exactBt08010Cont && !exactBt11003Cont && !exactBt11033Name &&
    !exactBt05004Cont && !exactBt08059MordredKick && !supportedConstructContinuousCondition) {
    unresolved.push('continuous board condition is not represented by the supported continuous AST');
  }
  if (/ผู้เล่นทุกคน|ผู้เล่นแต่ละคน/.test(effectText) && !exactKd02001Wipe && !exactBt11020 && !exactBt11021 && !exactBt11022 && !exactBt12056 && !exactBt07027Header) unresolved.push('multi-player target resolution is not represented by the supported plan');
  if (conditionalPrefix && conditions.length === 0 && !exactKd01015Exec && !natEffectHandled && !natInherent && !exactBt08010Cont && !exactBt11003Cont && !exactBt11033Name && !exactBt05004Cont && !exactSd07019Land) unresolved.push('condition expression is not fully represented by the supported condition AST');
  const exactNagaJuti = source === 'จุติ : เลือก Avatar "นาค" ที่เป็น Symbol สัตว์มหัศจรรย์ 1 ใบ ใน Avatar Zone ฝ่ายเรา Avatar ใบนั้น POWER +2';
  const equipEffectText = equipRestriction ? effectText.replace(/สวมใส่ได้\s*(?:เฉพาะ|แค่)[\s\S]*?เท่านั้น/u, '').trim() : effectText;
  // Composite clauses (Cost/POWER swap, printed protections, Magic-Zone destroy)
  // must stay in one piece; the " และ " split would cut "Cost และ POWER" apart.
  const compositeClauseText = /Cost\s*และ\s*POWER\s*มาสลับกัน|จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี|ทำลาย\s*Avatar[^:]*Magic Zone/.test(equipEffectText);
  const parts = standaloneKeywordDefinition || continuousAura || attachedPowerModifier !== undefined || attachedEndPhaseReady || exactNagaJuti || exactEndPhaseBuff || exactHellJuti || recognizedInherentRule || rraiwaEffectHandled || !equipEffectText
    ? [] : compositeClauseText ? [equipEffectText] : equipEffectText.split(/\s+(?:และ|จากนั้น)\s+/).map(part => part.trim()).filter(Boolean);
  if (exactNagaJuti) effects.push({ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'PERMANENT' });
  if (exactHellJuti) effects.push({ kind: 'summon_from_hell', cardType: 'Avatar', symbol: 'ยักษ์', powerAtMost: 3, count: 1, rested: false });
  if (exactEndPhaseBuff) {
    effects.push({ kind: 'modify_power', amount: 4, target: 'selected_avatar', duration: 'END_OF_TURN' });
    effects.push({ kind: 'schedule_avatar_destruction', target: 'selected_avatar', phase: 'END' });
  }
  if (exactBt04041) effects.push({ kind: 'reset_both_hands_and_draw', count: Number(exactBt04041[1]) });
  if (exactBt06014LastWords) effects.push({ kind: 'bt06_014_last_words_send_servant' });
  if (exactBt06016) effects.push({ kind: 'summon_servant_from_magic_zone', target: 'selected_avatar' });
  if (exactBt06066) effects.push({
    kind: 'recover_from_hell', cardType: 'Avatar', count: 1, destination: 'magicZone',
    fromOpponentHell: true, costAtLeast: 5, destinationPlayerId: 'self',
    renameTo: 'ข้ารับใช้ของ มนุษย์ดาว R18', setSymbolTo: 'เอเลี่ยน'
  });
  if (exactBt09018) effects.push({ kind: 'apply_alien_restriction_emblem' });
  if (exactBt09020Hand) effects.push({ kind: 'bt09_020_hand_summon' });
  if (exactBt09020Juti) effects.push({ kind: 'gal_capture_opponent_avatar', target: 'selected_avatar' });
  if (exactBt09061) effects.push({ kind: 'bt09_061_watch_battle_win', target: 'selected_avatar' });
  if (exactBt09062) effects.push({ kind: 'blank_avatar_abilities', targetScope: 'ALL_FIELD' });
  if (exactCc01059) effects.push({ kind: 'hospital_recover_from_hell' });
  if (exactCc02042Scout) effects.push({
    kind: 'scout_cards', count: 2, destination: 'hand', selectionMin: 1, selectionMax: 1,
    selectionSelector: { controller: 'self', cardTypes: [], colors: ['ฟ้า'], zones: [] },
    unselectedDeckPosition: 'bottom'
  });
  if (exactCc02042Activate) effects.push({ kind: 'survival_book_summon' });
  if (exactKd01015Exec) effects.push({ kind: 'kd01_015_choice' });
  if (exactKd03017) effects.push({ kind: 'blank_avatar_abilities', targetScope: 'SINGLE', target: 'selected_avatar' });
  if (exactKd04020) effects.push({ kind: 'kd04_020_battle_mod_recover' });
  if (exactKd02022) effects.push({ kind: 'recover_from_hell', cardType: 'Avatar', gemAtLeast: 3, count: 1, destination: 'hand' });
  if (exactKd02023) effects.push({
    kind: 'scout_cards', count: 5, destination: 'hand', selectionMin: 1, selectionMax: 1,
    selectionSelector: { controller: 'self', cardTypes: ['Avatar'], zones: [] },
    unselectedDeckPosition: 'bottom', bottomOrderAllowed: true
  });
  if (exactBt01040) effects.push({ kind: 'prevent_avatar_destruction', target: 'event_subject' });
  if (exactSirNatJuti) effects.push({ kind: 'equip_from_hell_to_self', nameIncludes: 'ไอ้นัท', count: 1 });
  if (exactBt08010BattlePurple) effects.push({ kind: 'modify_power_if_battling_color', color: 'ม่วง', amount: 3, duration: 'END_OF_BATTLE' });
  if (exactBt09026) effects.push({ kind: 'bt09_026_black_cat_ability' });
  if (exactBt11002) effects.push({ kind: 'equip_from_hell_to_self', cardType: 'Avatar', nameIncludes: 'ไอ้นัท', excludeExactName: 'ไอ้นัท คนข้ามเวลา', count: 1 });
  if (exactBt11003Negate) effects.push({ kind: 'bt11_003_negate_opponent_ability' });
  if (exactBt11018) effects.push({ kind: 'modify_power_per_named_avatar', names: ['ไอ้นัท', 'เซอร์นัท'], amountPerCard: 1, target: 'source_avatar', duration: 'END_OF_TURN' });
  if (exactBt11019HellEquip) effects.push({ kind: 'equip_self_from_hell', targetNames: ['ไอ้นัท', 'เซอร์นัท'] });
  if (exactBt11019BattlePurple) effects.push({ kind: 'change_battle_opponent_color', color: 'ม่วง', duration: 'END_OF_BATTLE' });
  if (exactBt11024) effects.push({ kind: 'bt11_024_penguin_hut_end_turn' });
  if (exactBt11033Scout) effects.push({
    kind: 'scout_cards', count: 5, destination: 'hand', selectionMin: 1, selectionMax: 1,
    selectionSelector: { controller: 'self', cardTypes: ['Avatar'], alternateNames: ['ไอ้นัท', 'เซอร์นัท', 'อัศวินตลิ่งชัน'], zones: [] },
    unselectedDeckPosition: 'shuffle'
  });
  if (exactBt11057) effects.push({ kind: 'bt11_057_shining_world', target: 'selected_avatar' });
  if (exactCc02011Header) effects.push({ kind: 'cc02_011_tutankhamun_juti' });
  if (exactSd06014) effects.push({ kind: 'sd06_014_go_monty', target: 'event_subject' });
  if (exactBt02012) effects.push({ kind: 'bt02_012_jack_juti' });
  if (exactBt07028) effects.push({ kind: 'bt07_028_wake_self' });
  if (exactKd02001Hand) effects.push({ kind: 'kd02_001_hand_summon' });
  if (exactKd02001Wipe) effects.push({ kind: 'kd02_001_board_wipe' });
  if (exactKd02002) effects.push({ kind: 'kd02_002_lilith_recover' });
  if (exactKd02003) effects.push({ kind: 'summon_from_hell', cardType: 'Avatar', name: createNameReference('นายนิรยบาล', true), count: 1, rested: false });
  if (exactKd02005) effects.push({ kind: 'kd02_005_doctor_juti' });
  if (exactKd02006) effects.push({ kind: 'kd02_006_attack_mill' });
  if (exactKd02014) effects.push({ kind: 'kd02_014_blood_pact' });
  if (exactKd02020) effects.push({ kind: 'kd02_020_hell_gate' });
  if (exactVirusDarkSummon) effects.push({ kind: 'virus_summon_from_dark_dimension' });
  if (exactBt11020) effects.push({ kind: 'bt11_020_blaster_last_words' });
  if (exactBt11021) effects.push({ kind: 'bt11_021_trojan_summon' });
  if (exactBt11022) effects.push({ kind: 'bt11_022_creeper_attack' });
  if (exactBt11059) effects.push({ kind: 'bt11_059_install_drive' });
  if (exactBt11060) effects.push({ kind: 'bt11_060_hijack_react', target: 'event_subject' });
  if (exactBt11069) effects.push({ kind: 'bt11_069_malware_zone' });
  if (exactBt09030) effects.push({ kind: 'bt09_030_lapine_hell_activate' });
  if (exactBt09031Act) effects.push({ kind: 'bt09_031_lucene_copy_magic' });
  if (exactBt06049) effects.push({ kind: 'bt06_049_generals_secret_plan' });
  if (exactBt08039Auto) effects.push({ kind: 'modify_power', amount: 1, target: 'source_avatar', duration: 'PERMANENT' });
  if (exactBt08039Act) effects.push({ kind: 'bt08_039_rotc_king_scout' });
  if (exactCc01019Act) effects.push({ kind: 'cc01_019_silent_lieutenant_lock', target: 'opponent_avatar' });
  if (exactBt05074) effects.push({ kind: 'bt05_074_free_summon_cost4' });
  if (exactBt05059) effects.push({ kind: 'bt05_059_black_code' });
  if (exactSuperAirPlane) effects.push({ kind: 'super_air_plane_summon' });
  if (exactCc03019Juti) effects.push({ kind: 'cc03_019_mammoth_juti' });
  if (exactCc03019LastWords) effects.push({ kind: 'cc03_019_mammoth_last_words' });
  if (exactCc03020Juti) effects.push({ kind: 'cc03_020_tony_juti' });
  if (exactCc03044) effects.push({ kind: 'cc03_044_bkk_moon', target: 'opponent_avatar' });
  if (exactBt01042) effects.push({ kind: 'bt01_042_ricky_counterfeiter', target: 'selected_avatar' });
  if (exactBt09050Win) effects.push({ kind: 'declare_alternative_win', reason: 'วิญญาณร้าย 3 ใบในมิติมืด (บลัดดี้แมรี่)', conditionKind: 'DARK_DIMENSION_EVIL_SPIRITS' });
  if (exactBt11056Win) effects.push({ kind: 'declare_alternative_win', reason: 'พระไตรปิฎก 3 ใบ + คณะเดินทางครบทีม', conditionKind: 'SHINING_JOURNEY_TRIPTIKA' });
  if (exactBt07034) effects.push({ kind: 'guess_top_deck_police', variant: 'BT07_034' });
  if (exactBt07035) effects.push({ kind: 'guess_top_deck_police', variant: 'BT07_035' });
  if (exactBt10038Banish) effects.push({ kind: 'bt10_038_attack_banish_top2' });
  if (exactBt06022HellSummon) effects.push({ kind: 'bt06_022_hell_summon' });
  if (exactCc02002) effects.push({ kind: 'cc02_002_hell_summon' });
  if (exactPrmo114) effects.push({ kind: 'prmo_114_hand_summon' });
  if (exactBt06023) effects.push({ kind: 'bt06_023_sac_mill_summon_bank' });
  if (exactBt10021Header) effects.push({ kind: 'bt10_021_modal_search' });
  if (exactBt07058Effect) effects.push({ kind: 'bt07_058_bank_portal' });
  if (exactSd07022) effects.push({ kind: 'bt05_074_free_summon_cost4', color: 'ฟ้า' });
  if (exactBt12056) effects.push({ kind: 'bt12_056_discard_all_draw' });
  if (exactSl02003) effects.push({ kind: 'sl02_003_attack_discard' });
  if (exactCc02035) effects.push({ kind: 'cc02_035_ecycle' });
  if (exactBt12017Header) effects.push({ kind: 'bt12_017_juti' });
  if (exactBt12016) effects.push({ kind: 'bt12_016_hitter_summon' });
  if (exactBt12065) effects.push({ kind: 'bt12_065_himlein_redirect' });
  if (exactBt09032Hand) effects.push({ kind: 'bt09_032_wendigo_hand_summon' });
  if (exactBt09032Wipe) effects.push({ kind: 'bt09_032_wendigo_wipe' });
  if (exactRm01021Hand) effects.push({ kind: 'rm01_021_manao_hand_summon' });
  if (exactMangoLastWords) effects.push({ kind: 'mango_last_words_to_magic_zone' });
  if (exactBt10040Juti) effects.push({ kind: 'bt10_040_juti' });
  if (exactBt10041End) effects.push({ kind: 'bt10_041_end_phase' });
  if (exactBt10063React) effects.push({ kind: 'bt10_063_mango_roots', target: 'opponent_field' });
  if (exactBt11070Tier4) effects.push({ kind: 'bt11_070_mango_land_recover' });
  if (exactBt12046Juti) effects.push({ kind: 'bt12_046_juti' });
  if (exactBt12047Attack) effects.push({ kind: 'bt12_047_attack_wake' });
  if (exactCc01050Header) effects.push({ kind: 'cc01_050_sd_plaza' });
  if (exactCc03021Hand) effects.push({ kind: 'cc03_021_hand_summon' });
  if (exactPrmo140MagicZone) effects.push({ kind: 'prmo_140_magic_zone_summon' });
  if (exactPrmo140Juti) effects.push({ kind: 'prmo_140_juti' });
  if (exactPrmo140Act) effects.push({ kind: 'prmo_140_summon_from_magic_zone' });
  if (exactPrmo153Juti) effects.push({ kind: 'prmo_153_juti' });
  if (exactBt02006RichMan) effects.push({ kind: 'bt02_006_rich_man_negate' });
  if (exactBt03057ExpensiveKingdom) effects.push({ kind: 'bt03_057_expensive_kingdom_search' });
  if (exactBt10003ModalHeader) effects.push({ kind: 'bt10_003_modal_search' });
  if (exactBt10003UniteBuff) effects.push({ kind: 'bt10_003_unite_buff' });
  if (exactBt10013Juti) effects.push({ kind: 'bt10_013_juti' });
  if (exactBt10013UniteSummon) effects.push({ kind: 'bt10_013_unite_summon' });
  if (exactBt10032HellSummon) effects.push({ kind: 'bt10_032_hell_summon' });
  if (exactBt10047UniteWake) effects.push({ kind: 'bt10_047_unite_wake' });
  if (exactRm01011Juti) effects.push({ kind: 'rm01_011_juti' });
  if (exactRm01011ModScout) effects.push({ kind: 'rm01_011_mod_scout_mill' });
  if (exactCc03049Equip) effects.push({ kind: 'cc03_049_on_equip_destroy_magic' });
  if (exactCc03049AttackWake) effects.push({ kind: 'cc03_049_attack_discard2_wake' });
  if (exactKd04017) effects.push({ kind: 'kd04_017_micro_plaza_search' });
  if (exactKd04004Any) effects.push({ kind: 'kd04_004_proto_migraine_evolve' });
  if (exactKd04004Attack) effects.push({ kind: 'kd04_004_proto_migraine_evolve', attackOnly: true });
  if (exactCc03004Hand) effects.push({ kind: 'cc03_004_hand_summon_attach_mod' });
  if (exactCc03004Battle) effects.push({ kind: 'cc03_004_battle_start_evolve' });
  if (exactCc01045Header) effects.push({ kind: 'cc01_045_shop_rule' });
  if (exactKd04001Header) effects.push({ kind: 'kd04_001_critical_migraine_modal' });
  if (exactKd04012Cast) effects.push({ kind: 'kd04_012_grant_battle_all' });
  if (exactKd04012HellAct) effects.push({ kind: 'kd04_012_hell_exile_attach_mods' });
  if (exactBt10031Header) effects.push({ kind: 'bt10_031_modal' });
  if (exactBt07027Header) effects.push({ kind: 'bt07_027_bgn_juti' });
  if (exactBt12042Juti) effects.push({ kind: 'bt12_042_juti_equip' });
  if (exactBt07061React) effects.push({ kind: 'bt07_061_end_show_bounce', target: 'event_subject' });
  if (exactCc01046React) effects.push({ kind: 'cc01_046_zero_base_power', target: 'selected_avatar' });
  if (exactBt02043Rps) effects.push({ kind: 'bt02_043_rps_destroy' });
  if (exactCc03001Juti) effects.push({ kind: 'cc03_001_shiva_juti' });
  if (exactCc03001Act) effects.push({ kind: 'cc03_001_shiva_destroy_and_buff' });
  if (exactCc03003Field) effects.push({ kind: 'cc03_003_indra_field_scout' });
  if (exactCc03003Hell) effects.push({ kind: 'cc03_003_indra_hell_end' });
  if (exactBt10001Negate) effects.push({ kind: 'bt10_001_ganesha_negate' });
  if (exactBt09001Combined || exactBt09001Line1) effects.push({ kind: 'bt09_001_shiva_wheelchair_summon' });
  if (exactCc03042Exchange) effects.push({ kind: 'cc03_042_equivalent_exchange' });
  if (exactBt06004Act) effects.push({ kind: 'bt06_004_naga_match_power' });
  if (exactBt07001Act) effects.push({ kind: 'bt07_001_flip_own_life_activate' });
  if (exactBt05004Summon) effects.push({ kind: 'bt05_004_tristan_destroy_field' });
  if (exactBt05014Juti) effects.push({ kind: 'bt05_014_lancelot_juti' });
  if (exactRm01006Juti) effects.push({ kind: 'rm01_006_arthur_juti' });
  if (exactSacredSwordMillHellEquip) effects.push({ kind: 'equip_self_from_hell', targetNames: ['อัศวินโต๊ะกลม'], millCount: 1 });
  if (exactBt08060HellEquip) effects.push({ kind: 'equip_self_from_hell', targetNames: ['อาเธอร์ ราชาแห่งอัศวินโต๊ะกลม'], exactTargetName: true, millCount: 0 });
  if (exactBt10057Effect) effects.push({ kind: 'bt10_057_one_two_two' });
  if (exactBt01020ShrineJuti) effects.push({ kind: 'bt01_020_shrine_juti' });
  if (exactBt03044PeeShrine) effects.push({ kind: 'bt03_044_pee_shrine' });
  if (exactCc01007Juti) effects.push({ kind: 'cc01_007_end_street_juti' });
  if (exactCc01014Act) effects.push({ kind: 'cc01_014_wutatu_equip' });
  if (exactPrmo059Beam) effects.push({ kind: 'prmo_059_beam' });
  if (exactSd02016VeryFatMan) effects.push({ kind: 'sd02_016_very_fat_man' });
  if (exactBt09012Juti) effects.push({ kind: 'bt09_012_handsome_kui_juti' });
  if (exactBt09013Juti) effects.push({ kind: 'bt09_013_handsome_hall_juti' });
  if (exactBt09014Juti) effects.push({ kind: 'bt09_014_handsome_nai_juti' });
  if (exactOdy1026Juti) effects.push({ kind: 'ody1_026_ricky_friend_juti' });
  for (const part of parts) {
    const draw = part.match(/^(?:ใน\s*[Mm]ain\s*[Pp]hase\s*ถัดไป\s*)?(?:จั่วการ์ด(?:จาก\s+Deck(?:\s+เรา)?)?)\s*(\d+)\s*ใบ(?:\s*หลังจากนั้นสับ Deck)?$/i);
    const flip = part.match(/^(?:สุ่ม\s*)?(หงาย|คว่ำ)\s*LIFE Card\s*(?:ใบบนสุด\s*)?(?:ของฝ่ายตรงข้าม|ของอีกฝ่าย|ฝ่ายตรงข้าม|ของเรา|ของฝ่ายเรา|ฝ่ายเรา)?\s*(?:ได้\s*)?(\d+)\s*ใบ/i);
    const power = part.match(/POWER\s*([+-])\s*(\d+)\b/i);
    const setPower = part.match(/POWER\s*(?:เท่ากับ|เป็น)\s*(\d+)\b/i);
    const symbolChange = part.match(/เปลี่ยน\s*Symbol(?:\s+ของ\s+Avatar\s+[^\s,]+)?\s*(?:เป็น)?\s*([^,;]+?)(?:\s+จนจบ(?:การต่อสู้|การโจมตี|เทิร์น)|\s+จนถึง Draw Phase ถัดไป|$)/i);
    const search = part.match(/นำ\s+(Avatar|Construct|Magic)\s+ชื่อ\s+(?:\"([^\"]+)\"|([^\s]+(?:\s+[^\s]+)*?))\s+(\d+)\s*ใบจาก\s+Deck\s+ขึ้นมือ(?:\s+หลังจากนั้นสับ\s+Deck)?/i);
    // BT11-075: "{mod}" icon shorthand + trailing zone phrase → canonical recover phrase.
    const recoveryPart = part.replace(/นำ\s*\{mod\}\s*ในนรกเรา\s*1\s*ใบ/u, 'นำ Modification Magic 1 ใบ จากนรกเรา');
    const recovery = recoveryPart.match(/^(?:ใน\s*[Mm]ain\s*[Pp]hase\s*ถัดไป\s*)?(?:นำ|เลือก(?:หยิบ)?|เนรเทศ)\s+(?:(Normal|Modification|React|Land)\s+)?(Avatar|Construct|Magic)\s*(?:ชื่อ\s*)?([\s\S]*?)\s*(?:ได้สูงสุด\s*)?(\d+)\s*ใบ\s*จาก\s*(?:ใน)?\s*นรก(?:เรา|ฝ่ายเรา|ของฝ่ายเรา)?\s*(ขึ้นมือ|กลับขึ้นมือ|กลับเข้า\s*Deck|ไว้บนสุดของ\s*Deck|ไว้ใต้\s*Deck|เนรเทศ)?$/i);
    // Composite deck-list mechanics ("โหนกระแส" deck) resolved before the
    // single-operation chain below.
    const deckOrHellSearch = part.match(/นำ\s*"([^"]+)"\s*จาก\s*Deck\s*หรือ\s*นรก\s*(\d+)\s*ใบขึ้นมือ/);
    const magicOrLandDestroy = /ทำลาย\s*การ์ด\s*(\d+)\s*ใบ\s*(?:ที่อยู่บน Magic Zone|บน Land Magic Zone)/.test(part);
    const destroyInMagicZone = /ทำลาย\s*Avatar[^:]*Magic Zone/.test(part);
    const swapCostPower = /Cost\s*และ\s*POWER\s*มาสลับกัน/.test(part);
    const suppressReady = /จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี/.test(part);
    const bounceFromMagicZone = /Magic Zone/.test(part) && /กลับขึ้นมือ/.test(part) && /Avatar/.test(part);
    const relocateMagicZone = /Magic Zone/.test(part) && /เข้าสู่|มาไว้ที่/.test(part) && /Avatar|การ์ด/.test(part) && !/กลับขึ้นมือ/.test(part);
    // ODY1-084 เจ้ากล้าดียังไง: "เลือก Avatar ที่ประกาศโจมตีและส่งลงนรก" is the same attacker-to-Hell effect as BT01-039.
    const sendAttackerToHell = /ส่ง\s*Avatar[^:]*ลงนรก/.test(part) || /^เลือก\s*Avatar\s*ที่ประกาศโจมตีและส่งลงนรก$/u.test(part);
    const grantInPart = part.match(/ได้รับ\s*(สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง)/);
    if (deckOrHellSearch) {
      effects.push({ kind: 'search_deck_or_hell_to_hand', cardType: 'Construct', name: createNameReference(deckOrHellSearch[1].trim(), true), count: Number(deckOrHellSearch[2]) });
      continue;
    }
    if (magicOrLandDestroy) {
      effects.push({ kind: 'destroy_magic_or_land_card' });
      continue;
    }
    if (swapCostPower) {
      effects.push({ kind: 'swap_cost_power', target: 'selected_avatar', duration: 'END_OF_BATTLE' });
      continue;
    }
    if (suppressReady) {
      effects.push({ kind: 'suppress_ready_after_attack' });
      continue;
    }
    if (destroyInMagicZone) {
      effects.push({ kind: 'destroy_avatar', target: 'selected_avatar' });
      const selfBuff = part.match(/Avatar\s+(?:ใบนี้|ตัวนี้)\s+POWER\s*([+-])\s*(\d+)/u);
      if (selfBuff) effects.push({ kind: 'modify_power', amount: Number(selfBuff[2]) * (selfBuff[1] === '-' ? -1 : 1), target: 'source_avatar', duration: 'PERMANENT' });
      continue;
    }
    if (bounceFromMagicZone) {
      effects.push({ kind: 'bounce_from_magic_zone', target: 'selected_avatar' });
      continue;
    }
    if (relocateMagicZone) {
      effects.push({ kind: 'relocate_to_magic_zone', target: 'selected_avatar' });
      if (/การ์ดใบนี้เข้าสู่|และการ์ดใบนี้/.test(part)) effects.push({ kind: 'relocate_to_magic_zone', target: 'source_avatar' });
      if (/เมื่อเริ่มต้น Main Phase ถัดไปของเรา\s*อัญเชิญการ์ดใบนี้/.test(part)) effects.push({ kind: 'schedule_delayed_self_summon' });
      continue;
    }
    if (sendAttackerToHell && timing.event === 'ATTACK_DECLARED') {
      effects.push({ kind: 'destroy_avatar', target: 'event_subject' });
      continue;
    }
    if (grantInPart) {
      const grantTarget = /เลือก\s*Avatar/.test(source) ? 'selected_avatar' as const
        : /Avatar\s+(?:ใบนี้|ตัวนี้)/.test(part) ? 'source_avatar' as const : 'all_own_avatars' as const;
      effects.push({ kind: 'grant_keyword', keyword: grantInPart[1], target: grantTarget,
        ...(/จนจบเทิร์นถัดไป/.test(part) ? { expiresAtTurnNumberOffset: 1 } : {}) });
      continue;
    }
    const movementTarget = /Avatar/.test(part) && /ตัวนั้น|ใบนั้น|Avatar\s+1\s*ใบ/.test(part);
    const hellSummon = part.match(/^อัญเชิญ\s+Avatar\s+(?:ชื่อ\s*)?(?:\"([^\"]+)\"|“([^”]+)”|([^,]+?))\s+จาก(?:ใน)?นรก(?:เรา|ฝ่ายเรา)(?:\s+ลง\s+Avatar Zone)?(?:\s+ในสภาพ(นอน|ตื่น))?$/i);
    const destroy = movementTarget && /ทำลาย\s*(?:Avatar|การ์ดใบนี้)/.test(part);
    const bounce = movementTarget && (/กลับขึ้นมือ/.test(part) || /นำการ์ดใบนั้นขึ้นมือ/.test(part));
    const banish = movementTarget && /เนรเทศ/.test(part);
    const constructTarget = /Construct/.test(part) && /ตัวนั้น|ใบนั้น|Construct\s+1\s*ใบ/.test(part);
    const destroyConstruct = constructTarget && /ทำลาย\s*(?:Construct|การ์ดใบนี้)/.test(part);
    const deckReturn = /สอดแนม/.test(part) ? null : part.match(/นำ\s+(?:การ์ด|Avatar|Construct)?[^:]{0,80}(?:กลับเข้า\s*Deck|ไว้บนสุดของ\s*Deck|ไว้ใต้\s*Deck)/);
    const sacrificeEffect = /เซ่นไหว้/.test(part) && !split.costText;
    const scout = part.match(/สอดแนม[^\d]{0,50}(\d+)\s*ใบ/);
    const mill = part.match(/ธรณีสูบ(?:\s*\([^)]*\))?[^\d]*(\d+)\s*ใบ/);
    const cancelsPlayedMagic = /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card\s*ใบนั้น/.test(part) || /ยกเลิกผลของการ์ดใบนั้น/.test(part);
    const controlChange = /เปลี่ยนการควบคุม/.test(part) && /Avatar/.test(part);
    const permanentJutiBuff = source === 'จุติ : เลือก Avatar "นาค" ที่เป็น Symbol สัตว์มหัศจรรย์ 1 ใบ ใน Avatar Zone ฝ่ายเรา Avatar ใบนั้น POWER +2';
    const endPhaseBuff = source === 'เลือก Avatar บนสนามเรา 1 ใบ POWER +4 และจะถูกทำลายในตอน End Phase';
    const duration = /จนจบการต่อสู้/.test(part) ? 'END_OF_BATTLE' : /จนจบการโจมตี/.test(part) ? 'END_OF_ATTACK' : /จนจบเทิร์น/.test(part) || endPhaseBuff && /^POWER\s*\+4$/u.test(part) ? 'END_OF_TURN' : /จนถึง Draw Phase ถัดไป/.test(part) ? 'NEXT_DRAW_PHASE' : permanentJutiBuff && /^POWER\s*\+2$/u.test(part) ? 'PERMANENT' : undefined;
    const sourceTriggeredSelfPower = timing.event === 'ATTACK_DECLARED' && timing.eventSubject === 'SOURCE' &&
      /^POWER\s*[+-]\s*\d+\s+จนจบเทิร์น$/u.test(part);
    if (endPhaseBuff && /จะถูกทำลายในตอน End Phase/u.test(part)) effects.push({ kind: 'schedule_avatar_destruction', target: 'selected_avatar', phase: 'END' });
    else if (destroy) effects.push({ kind: 'destroy_avatar', target: 'selected_avatar' });
    else if (bounce) effects.push({ kind: 'bounce_avatar', target: 'selected_avatar' });
    else if (banish) effects.push({ kind: 'banish_avatar', target: 'selected_avatar' });
    else if (destroyConstruct) effects.push({ kind: 'destroy_construct', target: 'selected_construct' });
    else if (constructTarget && /กลับขึ้นมือ/.test(part)) effects.push({ kind: 'bounce_construct', target: 'selected_construct' });
    else if (constructTarget && /เนรเทศ/.test(part)) effects.push({ kind: 'banish_construct', target: 'selected_construct' });
    else if (deckReturn && !recovery) effects.push({ kind: 'return_to_deck', target: 'selected_card',
      count: Number(deckReturn[0].match(/(\d+)\s*ใบ/)?.[1] ?? 1),
      position: /กลับเข้า\s*Deck/.test(deckReturn[0]) ? 'shuffle' : /บนสุด/.test(deckReturn[0]) ? 'top' : 'bottom' });
    else if (recovery) {
      const recoveryText = recovery[3].trim();
      const recoveryNames = [...recoveryText.matchAll(/["“]([^"”]+)["”]/g)].map(match => createNameReference(match[1].trim(), true));
      const names = recoveryNames.length ? recoveryNames
        : recoveryText && !/Cost|POWER|Gem|symbol|color|สี/i.test(recoveryText)
          ? [createNameReference(recoveryText, false)] : [];
      const destination = /บนสุด/.test(recovery[5] ?? '') ? 'deck_top'
        : /ใต้\s*Deck/.test(recovery[5] ?? '') ? 'deck_bottom'
          : /เนรเทศ/.test(recovery[5] ?? '') || /^เนรเทศ/u.test(part) ? 'banish' : 'hand';
      effects.push({ kind: 'recover_from_hell', cardType: recovery[2] as 'Avatar' | 'Construct' | 'Magic',
        ...(recovery[1] ? { magicSubtype: recovery[1] as 'Normal' | 'Modification' | 'React' | 'Land' } : {}),
        ...(names[0] ? { name: names[0] } : {}), ...(names.length > 1 ? { alternateNames: names.slice(1) } : {}),
        count: Number(recovery[4]), destination });
    }
    else if (hellSummon) effects.push({ kind: 'summon_from_hell', cardType: 'Avatar',
      name: createNameReference((hellSummon[1] ?? hellSummon[2] ?? hellSummon[3]).trim(), !!(hellSummon[1] || hellSummon[2])),
      count: 1, rested: hellSummon[4] === 'นอน' });
    else if (sacrificeEffect && /Avatar/.test(part)) effects.push({ kind: 'sacrifice_avatar', target: 'selected_avatar' });
    else if (cancelsPlayedMagic) effects.push({ kind: 'cancel_pending_magic' });
    else if (controlChange) {
      const controlDuration = /จนจบเทิร์น/.test(part) ? 'END_OF_TURN'
        : /จนจบการต่อสู้|จนจบการโจมตี/.test(part) ? 'END_OF_BATTLE' : undefined;
      if (controlDuration) effects.push({ kind: 'change_control', target: 'selected_avatar', duration: controlDuration });
      else unresolved.push('control change has no supported expiration timing');
    }
    else if (scout) {
      const scoutCount = Number(scout[1]);
      const topOrder = /(?:ไว้|วาง|เรียง).*บนสุด|บนสุด.*Deck|เรียงลำดับตามใจชอบ/.test(part);
      const bottomOrder = /(?:ไว้|วาง|เรียง).*ใต้\s*Deck|ล่างสุด/.test(part);
      const destination: 'hand' | 'hell' | 'deck' | undefined = /ขึ้นมือ/.test(part) ? 'hand'
        : topOrder || bottomOrder ? 'deck' : /ลงนรก/.test(part) ? 'hell' : undefined;
      const deckPosition = topOrder ? 'top' : bottomOrder ? 'bottom' : undefined;
      const selectedCount = Number(part.match(/(?:เลือก|นำ|หยิบ)[^\n:]{0,100}?(\d+)\s*ใบ[^\n:]{0,100}?(?:จากที่\s*สอดแนม|จากที่\s*แสดง|ขึ้นมือ|ลงนรก|ไว้)/)?.[1]
        ?? (/เลือกนำการ์ดใบนั้น|เลือกการ์ดใบนั้น|นำการ์ดใบนั้น/.test(part) ? 1
          : destination === 'deck' && /สอดแนม[^\d]{0,50}\d+\s*ใบ[^:]*?(?:เรียงลำดับตามใจชอบ|ไว้บนสุด|ไว้ใต้\s*Deck|ล่างสุด)/.test(part) ? scoutCount : 0));
      const selectionText = part.match(/(?:เลือก|นำ|หยิบ)\s+([\s\S]{0,140}?)(?=\s+\d+\s*ใบ|\s+จากที่\s*สอดแนม|\s+จากที่\s*แสดง)/)?.[1];
      const baseSelector = selectionText ? parseSelector(selectionText) : undefined;
      const multiQuotedNames = selectionText ? [...selectionText.matchAll(/["“]([^"”]+)["”]/g)].map(m => m[1].trim()).filter(Boolean) : [];
      const selectionSelector = baseSelector && multiQuotedNames.length > 1
        ? { ...baseSelector, alternateNames: multiQuotedNames }
        : baseSelector;
      const unselectedDeckPosition: 'top' | 'bottom' | 'shuffle' = /การ์ดที่เหลือ[^.\n]{0,80}?(?:ไว้ใต้\s*Deck|ล่างสุด)/.test(part) ? 'bottom'
        : (/การ์ดที่เหลือ[^.\n]{0,80}?(?:ไว้บนสุด|บนสุดของ Deck)/.test(part) || (destination === 'deck' && deckPosition === 'top' && selectedCount === scoutCount)) ? 'top' : 'shuffle';
      effects.push({ kind: 'scout_cards', count: scoutCount,
        ...(destination ? { destination } : {}), ...(destination === 'deck' && deckPosition ? { deckPosition } : {}),
        ...(destination && selectedCount > 0 ? { selectionMin: /สามารถ/.test(part) ? 0 : selectedCount, selectionMax: selectedCount } : {}),
        ...(selectionSelector ? { selectionSelector } : {}), unselectedDeckPosition });
    }
    else if (mill) effects.push({ kind: 'mill_self', count: Number(mill[1]) });
    else if (draw) effects.push({ kind: 'draw_self', count: Number(draw[1]) });
    else if (search) effects.push({ kind: 'search_deck_to_hand', cardType: search[1],
      name: createNameReference((search[2] ?? search[3]).trim(), !!search[2]), count: Number(search[4]), shuffle: /สับ\s*Deck/i.test(effectText) });
    else if (flip && /(ฝ่ายตรงข้าม|อีกฝ่าย|ของเรา|ฝ่ายเรา)/.test(part)) {
      const allowWhileCritical = /แม้อยู่ในสถานะสาหัส|แม้(?:ผู้เล่นจะ)?อยู่ในสถานะสาหัส/.test(part);
      if (flip[1] === 'คว่ำ' && /สาหัส/.test(part) && !allowWhileCritical) {
        unresolved.push('Critical-state LIFE restriction is stated but its exception cannot be mapped exactly');
      }
      effects.push({ kind: 'flip_life', face: flip[1] === 'หงาย' ? 'up' : 'down', count: Number(flip[2]),
        player: /ฝ่ายตรงข้าม|อีกฝ่าย/.test(part) ? 'opponent' : 'self', allowWhileCritical, ...(/สุ่ม/.test(part) ? { random: true } : {}) });
    } else if (symbolChange && duration && /Avatar/.test(part) && !/ทุกใบ|ทั้งหมด/.test(part)) {
      const symbol = symbolChange[1].replace(/^เป็น\s*/, '').trim();
      if (symbol) effects.push({ kind: 'change_symbol', symbol, target: 'selected_avatar', duration });
      else unresolved.push('Symbol change has no unambiguous destination Symbol');
    } else if ((power || setPower) && duration && (/Avatar/.test(part) || sourceTriggeredSelfPower) && !/ทุกใบ|ทั้งหมด/.test(part)) {
      effects.push(power
        ? { kind: 'modify_power', amount: Number(power[2]) * (power[1] === '-' ? -1 : 1),
          target: sourceTriggeredSelfPower ? 'source_avatar' : 'selected_avatar', duration }
        : { kind: 'set_power', value: Number(setPower![1]), target: 'selected_avatar', duration });
    } else {
      unresolved.push('effect clause has no complete verified Phase 2 primitive mapping');
    }
  }
  if (split.costText && !cost && !(rraiwaEffectHandled && !exactCc01059) && !starterInherent && !hoanKrasaeInherent && !nagaDeckInherent && !knightDeckInherent && !kuiNaiHallInherent) unresolved.push('cost syntax is not represented by a validated typed cost primitive');
  if (split.costText && cost && cost.kind !== 'discard_from_hand' && cost.kind !== 'sacrifice_avatar') unresolved.push('typed cost primitive is not part of the Phase 2 atomic effect resolver');
  const keywordOnly = standaloneKeywordDefinition || (effects.length === 0 && keywordSpecs.some(spec => spec.kind === 'COMBAT_KEYWORD') && !split.costText && !/(?:เลือก|จั่ว|POWER\s*[+-]|POWER\s*(?:เท่ากับ|เป็น)|หงาย LIFE|คว่ำ LIFE|ทำลาย|กลับขึ้นมือ|เนรเทศ|สอดแนม|ธรณีสูบ|นำ.*(?:Deck|นรก)|อัญเชิญ)/i.test(effectText));
  if (!effects.length && !keywordOnly && !continuousAura && !equipRestriction && attachedPowerModifier === undefined && !attachedEndPhaseReady && !recognizedInherentRule && !unresolved.length) unresolved.push('effect clause has no complete verified Phase 2 primitive mapping');
  const duration = /จนจบการต่อสู้/.test(effectText) ? 'END_OF_BATTLE' : /จนจบการโจมตี/.test(effectText) ? 'END_OF_ATTACK' : /จนจบเทิร์น/.test(effectText) ? 'END_OF_TURN' : /จนถึง Draw Phase ถัดไป/.test(effectText) ? 'NEXT_DRAW_PHASE' : undefined;
  // A control-change clause describes its target inside the cost sentence
  // ("เลือก Avatar 1 ตัว บน Avatar Zone ฝั่งตรงข้ามที่ Cost ไม่เกิน 3 และมีสภาพนอน"),
  // so the selector must be derived from the whole clause, not the effect text alone.
  const controlChangeClause = /เปลี่ยนการควบคุม/.test(split.effectText);
  const clauseSelector = controlChangeClause
    ? parseSelector(`${split.costText ?? ''} ${split.effectText}`)
    : parseEffectSelector(effectText);
  // A keyword-grant activation ("เลือก Avatar 1 ใบ บน Avatar Zone : … ได้รับ โล่มนุษย์")
  // targets any Avatar on any Avatar Zone; the trailing "ของฝ่ายตรงข้าม" in the
  // duration text must not restrict the selector to opponents.
  const grantSelectorOverride = effects.some(effect => effect.kind === 'grant_keyword' && effect.target === 'selected_avatar') &&
    /เลือก\s*Avatar\s*1\s*ใบ\s*บน Avatar Zone/.test(source);
  if (/ถ้า|หาก|ตราบเท่าที่/.test(effectText) && !keywordOnly && !continuousAura && !recognizedInherentRule && !rraiwaEffectHandled) unresolved.push('condition expression is not fully represented by the supported condition AST');
  if (/(?:เลือก|POWER|ทำลาย|กลับขึ้นมือ|เนรเทศ|สอดแนม|ธรณีสูบ|นำ.*(?:Deck|นรก)|อัญเชิญ)/i.test(effectText) && !effects.length && !keywordOnly && !continuousAura && !recognizedInherentRule && !rraiwaEffectHandled) unresolved.push('targeted or zone-changing operation lacks a complete executable plan');
  // A summon straight from the Deck (e.g. เปลี่ยนเมน's tutor-summon) has no
  // executable primitive; a partial parse that resolved only the surrounding
  // operations must fail closed instead of dropping the summon silently.
  if (/อัญเชิญ[^:]{0,80}จาก\s*Deck/.test(effectText) && !recognizedInherentRule && !exactBt06049 && !exactBt06023 && !exactCc03001Juti && !exactRm01006Juti && !exactBt01020ShrineJuti && !exactBt03044PeeShrine) unresolved.push('Deck summon has no executable plan');
  return {
    source, ...(split.costText ? { costText: split.costText } : {}), effectText: split.effectText,
    costEffectSeparator: split.separator, keywords, keywordSpecs, timing, ...(cost ? { cost } : {}), conditions,
    ...(exactNagaJuti ? { selector: { controller: 'self' as const, cardTypes: ['Avatar'], zones: ['บนสนาม' as const],
      name: createNameReference('นาค', true), symbol: 'สัตว์มหัศจรรย์' } }
      : exactHellJuti ? { selector: { controller: 'self' as const, cardTypes: ['Avatar'], zones: ['ในนรก' as const], symbol: 'ยักษ์' } }
        : exactBt06016 ? { selector: { controller: 'self' as const, cardTypes: ['Avatar'], zones: ['Magic Zone' as const, 'บนสนาม' as const],
          name: createNameReference('ข้ารับใช้ของ มนุษย์ดาว R18', true) } }
        : exactBt01042 ? { selector: { controller: 'opponent' as const, cardTypes: ['Avatar'], zones: ['Avatar Zone' as const, 'บนสนาม' as const], rested: true } }
        : (exactBt09020Juti || exactKd03017) ? { selector: { controller: 'opponent' as const, cardTypes: ['Avatar'], zones: ['Avatar Zone' as const, 'บนสนาม' as const] } }
        : exactBt09061 ? { selector: { controller: 'self' as const, cardTypes: ['Avatar'], zones: ['Avatar Zone' as const, 'บนสนาม' as const] } }
        : grantSelectorOverride ? { selector: { controller: 'either' as const, cardTypes: ['Avatar'], zones: ['บนสนาม' as const] } }
          : clauseSelector ? { selector: clauseSelector } : {}), ...(equipRestriction ? { equipRestriction } : {}),
    ...(attachedPowerModifier !== undefined ? { attachedPowerModifier } : {}), ...(attachedEndPhaseReady ? { attachedEndPhaseReady } : {}),
    ...(recognizedInherentRule ? { recognizedInherentRule: true } : {}), ...(duration ? { duration } : {}),
    quotedReferences, exactNameReferences, effects, unresolved: [...new Set(unresolved)]
  };
}

export function toEffectDefinitions(
  effects: CardTextEffect[], actorId: string, targetInstanceIds: string[] = [], targetPlayerId?: string,
  sourceInstanceId?: string, state?: GameState, costInstanceIds: string[] = []
): EffectDefinition[] {
  let targetIndex = 0;
  let lastAvatarTargetId = '';
  return effects.map(effect => {
    if (effect.kind === 'draw_self') return { kind: 'draw', playerId: actorId, count: effect.count };
    if (effect.kind === 'flip_life') return {
      kind: 'flip_life', playerId: targetPlayerId ?? (effect.player === 'self' ? actorId : ''),
      face: effect.face, count: effect.count, allowWhileCritical: effect.allowWhileCritical, ...(effect.random ? { random: true } : {})
    };
    if (effect.kind === 'schedule_avatar_destruction') return {
      kind: 'schedule_avatar_destruction', targetId: lastAvatarTargetId, playerId: actorId
    };
    if (effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar') {
      // "event_subject" binds to the attacking Avatar supplied by the caller when
      // one is available (React response), otherwise the trigger engine injects
      // the event subject at dispatch time.
      const targetId = effect.target === 'event_subject'
        ? (targetInstanceIds.length > 0 ? targetInstanceIds[targetIndex++] : '')
        : targetInstanceIds[targetIndex++];
      return effect.kind === 'destroy_avatar' ? { kind: 'destroy_avatar', targetId }
        : effect.kind === 'bounce_avatar' ? { kind: 'bounce_avatar', targetId }
        : { kind: 'banish_avatar', targetId };
    }
    if (effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct')
      return { kind: effect.kind, targetId: targetInstanceIds[targetIndex++] };
    if (effect.kind === 'return_to_deck') {
      const instanceIds = targetInstanceIds.slice(targetIndex, targetIndex + effect.count);
      targetIndex += effect.count;
      return { kind: 'return_to_deck', instanceIds, position: effect.position };
    }
    if (effect.kind === 'sacrifice_avatar') return { kind: 'sacrifice_avatar', targetId: targetInstanceIds[targetIndex++] };
    if (effect.kind === 'change_control') {
      const targetId = targetInstanceIds[targetIndex++] ?? '';
      return { kind: 'change_avatar_control_temporary', targetId, controllerId: actorId };
    }
    if (effect.kind === 'scout_cards') {
      const filterTypes = effect.selectionSelector?.cardTypes?.length
        ? effect.selectionSelector.cardTypes.filter((t): t is Card['type'] => ['Avatar', 'Construct', 'Magic', 'Life'].includes(t))
        : undefined;
      const filterColors = effect.selectionSelector?.colors?.length ? effect.selectionSelector.colors : undefined;
      const filterSymbols = effect.selectionSelector?.symbol ? [effect.selectionSelector.symbol] : undefined;
      const filterNames = effect.selectionSelector?.alternateNames?.length
        ? effect.selectionSelector.alternateNames
        : effect.selectionSelector?.name ? [effect.selectionSelector.name.value] : undefined;
      const hasFilter = Boolean(filterTypes || filterColors || filterSymbols || filterNames);
      return { kind: 'scout_cards', playerId: actorId, count: effect.count,
        ...(effect.destination ? { destination: effect.destination } : {}), ...(effect.deckPosition ? { deckPosition: effect.deckPosition } : {}),
        selectionMin: effect.selectionMin ?? 0,
        selectionMax: effect.selectionMax ?? (effect.destination ? effect.count : 0),
        ...(effect.unselectedDeckPosition ? { unselectedDeckPosition: effect.unselectedDeckPosition } : {}),
        ...(effect.deckPosition === 'top' ? { topOrderAllowed: true } : {}),
        ...(effect.bottomOrderAllowed ? { bottomOrderAllowed: true } : {}),
        ...(hasFilter ? { selectionFilter: {
          ...(filterTypes ? { types: filterTypes } : {}),
          ...(filterColors ? { colors: filterColors } : {}),
          ...(filterSymbols ? { symbols: filterSymbols } : {}),
          ...(filterNames ? { namesIncludes: filterNames } : {})
        } } : {}) };
    }
    if (effect.kind === 'mill_self') return { kind: 'mill', playerId: actorId, count: effect.count };
    if (effect.kind === 'cancel_pending_magic') return { kind: 'cancel_pending_magic' };
    if (effect.kind === 'search_deck_or_hell_to_hand') return {
      kind: 'search_deck_or_hell_to_hand', playerId: actorId, name: effect.name.value,
      matching: effect.name.matching, cardType: effect.cardType, count: effect.count
    };
    if (effect.kind === 'grant_keyword') {
      const targetId = effect.target === 'source_avatar' ? sourceInstanceId ?? ''
        : effect.target === 'selected_avatar' ? targetInstanceIds[targetIndex++] ?? '' : '';
      return { kind: 'grant_keyword', targetId, playerId: actorId, keyword: effect.keyword,
        ...(effect.expiresAtTurnNumberOffset ? { expiresAtTurnNumberOffset: effect.expiresAtTurnNumberOffset } : {}) };
    }
    if (effect.kind === 'relocate_to_magic_zone') {
      const targetId = effect.target === 'source_avatar' ? sourceInstanceId ?? '' : targetInstanceIds[targetIndex++] ?? '';
      return { kind: 'relocate_avatar_to_magic_zone', targetId, controllerId: actorId };
    }
    if (effect.kind === 'schedule_delayed_self_summon') {
      return { kind: 'schedule_delayed_summon', targetId: sourceInstanceId ?? '', playerId: actorId };
    }
    if (effect.kind === 'swap_cost_power') {
      return { kind: 'swap_cost_and_power', targetId: targetInstanceIds[targetIndex++] ?? '', expiresAt: 'END_OF_BATTLE' };
    }
    if (effect.kind === 'destroy_magic_or_land_card') return { kind: 'destroy_magic_or_land_card', actorId };
    if (effect.kind === 'bounce_from_magic_zone') {
      return { kind: 'bounce_avatar_from_magic_zone', targetId: targetInstanceIds[targetIndex++] ?? '', actorId };
    }
    if (effect.kind === 'suppress_ready_after_attack') {
      return { kind: 'suppress_ready_after_attack', targetId: sourceInstanceId ?? '' };
    }
    if (effect.kind === 'reset_both_hands_and_draw') {
      return { kind: 'reset_both_hands_and_draw', count: effect.count };
    }
    if (effect.kind === 'blank_avatar_abilities') {
      return effect.targetScope === 'ALL_FIELD'
        ? { kind: 'blank_avatar_abilities', targetScope: 'ALL_FIELD' }
        : { kind: 'blank_avatar_abilities', targetScope: 'SINGLE', targetId: targetInstanceIds[targetIndex++] ?? '' };
    }
    if (effect.kind === 'hospital_recover_from_hell') {
      const instanceIds = targetInstanceIds.slice(targetIndex, targetIndex + 1);
      if (instanceIds.length > 0) targetIndex += 1;
      return { kind: 'hospital_recover_from_hell', playerId: actorId, instanceIds };
    }
    if (effect.kind === 'survival_book_summon') {
      return {
        kind: 'survival_book_summon',
        sourceInstanceId: sourceInstanceId ?? '',
        targetId: targetInstanceIds[targetIndex++] ?? '',
        paymentIds: costInstanceIds
      };
    }
    if (effect.kind === 'apply_alien_restriction_emblem') {
      return { kind: 'apply_alien_restriction_emblem', playerId: actorId };
    }
    if (effect.kind === 'bt09_020_hand_summon') {
      return {
        kind: 'bt09_020_hand_summon',
        sourceInstanceId: sourceInstanceId ?? '',
        sacrificeIds: targetInstanceIds.slice(targetIndex)
      };
    }
    if (effect.kind === 'gal_capture_opponent_avatar') {
      return {
        kind: 'gal_capture_opponent_avatar',
        sourceInstanceId: sourceInstanceId ?? '',
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'summon_servant_from_magic_zone') {
      return { kind: 'summon_servant_from_magic_zone', targetId: targetInstanceIds[targetIndex++] ?? '' };
    }
    if (effect.kind === 'bt06_014_last_words_send_servant') {
      return { kind: 'bt06_014_last_words_send_servant', playerId: actorId, ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {}) };
    }
    if (effect.kind === 'kd01_015_choice') {
      return { kind: 'kd01_015_choice', playerId: actorId, ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {}) };
    }
    if (effect.kind === 'kd04_020_battle_mod_recover') {
      return { kind: 'kd04_020_battle_mod_recover', playerId: actorId, ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {}) };
    }
    if (effect.kind === 'bt09_061_watch_battle_win') {
      return { kind: 'bt09_061_watch_battle_win', targetId: targetInstanceIds[targetIndex++] ?? '' };
    }
    if (effect.kind === 'prevent_avatar_destruction') {
      return { kind: 'prevent_avatar_destruction', targetId: targetInstanceIds[targetIndex++] ?? '' };
    }
    if (effect.kind === 'equip_from_hell_to_self') {
      return {
        kind: 'equip_from_hell_to_self',
        playerId: actorId,
        hostId: sourceInstanceId ?? '',
        nameIncludes: effect.nameIncludes,
        ...(effect.cardType ? { cardType: effect.cardType } : {}),
        ...(effect.excludeExactName ? { excludeExactName: effect.excludeExactName } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'modify_power_if_battling_color') {
      return {
        kind: 'modify_power_if_battling_color',
        sourceInstanceId: sourceInstanceId ?? '',
        color: effect.color,
        amount: effect.amount,
        expiresAt: effect.duration
      };
    }
    if (effect.kind === 'bt09_026_black_cat_ability') {
      return {
        kind: 'bt09_026_black_cat_ability',
        sourceInstanceId: sourceInstanceId ?? '',
        playerId: actorId,
        ...(targetInstanceIds[targetIndex] ? { opponentPlayerId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt11_003_negate_opponent_ability') {
      return {
        kind: 'bt11_003_negate_opponent_ability',
        sourceInstanceId: sourceInstanceId ?? '',
        playerId: actorId,
        exileAttachedIds: costInstanceIds
      };
    }
    if (effect.kind === 'modify_power_per_named_avatar') {
      return {
        kind: 'modify_power_per_named_avatar',
        targetId: sourceInstanceId ?? '',
        playerId: actorId,
        names: effect.names,
        amountPerCard: effect.amountPerCard,
        expiresAt: effect.duration
      };
    }
    if (effect.kind === 'equip_self_from_hell') {
      return {
        kind: 'equip_self_from_hell',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        targetNames: effect.targetNames,
        ...(effect.exactTargetName ? { exactTargetName: true } : {}),
        ...(effect.millCount !== undefined ? { millCount: effect.millCount } : {}),
        ...(targetInstanceIds[targetIndex] ? { hostTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'change_battle_opponent_color') {
      return {
        kind: 'change_battle_opponent_color',
        sourceInstanceId: sourceInstanceId ?? '',
        color: effect.color,
        expiresAt: effect.duration
      };
    }
    if (effect.kind === 'bt11_024_penguin_hut_end_turn') {
      return {
        kind: 'bt11_024_penguin_hut_end_turn',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt11_057_shining_world') {
      return {
        kind: 'bt11_057_shining_world',
        playerId: actorId,
        selectedAvatarId: targetInstanceIds[targetIndex++] ?? '',
        ...(targetInstanceIds[targetIndex] ? { hellSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt11_064_evolve_sir_nat') {
      return {
        kind: 'bt11_064_evolve_sir_nat',
        playerId: actorId,
        hostInstanceId: sourceInstanceId ?? '',
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {}),
        ...(targetInstanceIds[targetIndex] ? { deckTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc02_011_tutankhamun_juti') {
      return {
        kind: 'cc02_011_tutankhamun_juti',
        playerId: actorId,
        ...(targetInstanceIds.length > targetIndex ? { targetIds: targetInstanceIds.slice(targetIndex) } : {})
      };
    }
    if (effect.kind === 'sd06_014_go_monty') {
      return {
        kind: 'sd06_014_go_monty',
        playerId: actorId,
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'bt02_012_jack_juti') {
      return {
        kind: 'bt02_012_jack_juti',
        playerId: actorId,
        ...(targetInstanceIds[targetIndex] ? { deckTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt07_028_wake_self') {
      return {
        kind: 'bt07_028_wake_self',
        playerId: actorId,
        sourceAvatarId: sourceInstanceId ?? '',
        sacrificeAvatarId: costInstanceIds[0] ?? ''
      };
    }
    if (effect.kind === 'kd02_001_hand_summon') {
      return {
        kind: 'kd02_001_hand_summon',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        discardInstanceIds: costInstanceIds.slice(0, 2)
      };
    }
    if (effect.kind === 'kd02_001_board_wipe') {
      return {
        kind: 'kd02_001_board_wipe',
        playerId: actorId,
        sourceAvatarId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'kd02_002_lilith_recover') {
      return {
        kind: 'kd02_002_lilith_recover',
        playerId: actorId,
        banishInstanceIds: costInstanceIds.slice(0, 2),
        ...(targetInstanceIds[targetIndex] ? { recoverInstanceId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'kd02_005_doctor_juti') {
      return {
        kind: 'kd02_005_doctor_juti',
        playerId: actorId,
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'kd02_006_attack_mill') {
      return {
        kind: 'kd02_006_attack_mill',
        playerId: actorId,
        sourceAvatarId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'kd02_014_blood_pact') {
      return {
        kind: 'kd02_014_blood_pact',
        playerId: actorId
      };
    }
    if (effect.kind === 'kd02_020_hell_gate') {
      return {
        kind: 'kd02_020_hell_gate',
        playerId: actorId,
        discardInstanceId: costInstanceIds[0] ?? '',
        ...(targetInstanceIds[targetIndex] ? { hellSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'virus_summon_from_dark_dimension') {
      return {
        kind: 'virus_summon_from_dark_dimension',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        discardInstanceIds: costInstanceIds.slice(0, 2)
      };
    }
    if (effect.kind === 'bt11_020_blaster_last_words') {
      return {
        kind: 'bt11_020_blaster_last_words',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        ...(targetInstanceIds.length > targetIndex ? { darkSummonIds: targetInstanceIds.slice(targetIndex) } : {})
      };
    }
    if (effect.kind === 'bt11_021_trojan_summon') {
      return {
        kind: 'bt11_021_trojan_summon',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { debuffTargetId: targetInstanceIds[targetIndex++] } : {}),
        ...(targetInstanceIds[targetIndex] ? { buffTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt11_022_creeper_attack') {
      return {
        kind: 'bt11_022_creeper_attack',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { targetAvatarId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt11_059_install_drive') {
      return {
        kind: 'bt11_059_install_drive',
        playerId: actorId,
        ...(costInstanceIds.length ? { banishIds: costInstanceIds.slice(0, 2) } : {}),
        ...(targetInstanceIds[targetIndex] ? { darkSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt11_060_hijack_react') {
      return {
        kind: 'bt11_060_hijack_react',
        playerId: actorId,
        targetId: targetInstanceIds[targetIndex++] ?? '',
        ...(costInstanceIds[0] ? { banishId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt11_069_malware_zone') {
      return {
        kind: 'bt11_069_malware_zone',
        playerId: actorId,
        ...(costInstanceIds[0] ? { banishId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt09_030_lapine_hell_activate') {
      return {
        kind: 'bt09_030_lapine_hell_activate',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { preferSummonLucene: targetInstanceIds[targetIndex++] === 'SUMMON' } : {})
      };
    }
    if (effect.kind === 'bt09_031_lucene_copy_magic') {
      return {
        kind: 'bt09_031_lucene_copy_magic',
        playerId: actorId,
        discardInstanceId: costInstanceIds[0] ?? '',
        banishMagicId: targetInstanceIds[targetIndex++] ?? '',
        ...(targetInstanceIds[targetIndex] ? { copiedTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt06_049_generals_secret_plan') {
      return {
        kind: 'bt06_049_generals_secret_plan',
        playerId: actorId,
        ...(costInstanceIds.length ? { sacrificeIds: costInstanceIds.slice(0, 3) } : {}),
        ...(targetInstanceIds.length > targetIndex ? { deckSummonIds: targetInstanceIds.slice(targetIndex) } : {})
      };
    }
    if (effect.kind === 'bt08_039_rotc_king_scout') {
      return {
        kind: 'bt08_039_rotc_king_scout',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { preferredSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc01_019_silent_lieutenant_lock') {
      return {
        kind: 'cc01_019_silent_lieutenant_lock',
        playerId: actorId,
        sourceCardId: sourceInstanceId ?? '',
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'bt05_074_free_summon_cost4') {
      return {
        kind: 'bt05_074_free_summon_cost4',
        playerId: actorId,
        ...(effect.color ? { color: effect.color } : {}),
        ...(targetInstanceIds[targetIndex] ? { handAvatarId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt05_059_black_code') {
      const opponentId = state?.playerOrder.find(id => id !== actorId && !(state.eliminatedPlayerIds ?? []).includes(id));
      return {
        kind: 'bt05_059_black_code',
        playerId: actorId,
        ...(opponentId ? { targetPlayerId: opponentId } : {}),
        ...(costInstanceIds.length ? { sacrificeIds: costInstanceIds } : {})
      };
    }
    if (effect.kind === 'declare_alternative_win') {
      return {
        kind: 'declare_alternative_win',
        winnerId: actorId,
        reason: effect.reason,
        condition: effect.conditionKind === 'DARK_DIMENSION_EVIL_SPIRITS'
          ? { kind: 'DARK_DIMENSION_NAMED_COUNT_AT_LEAST', playerId: actorId, nameIncludes: 'วิญญาณร้าย', minCount: 3 }
          : { kind: 'SHINING_JOURNEY_TRIPTIKA', playerId: actorId }
      };
    }
    if (effect.kind === 'super_air_plane_summon') {
      return { kind: 'super_air_plane_summon', playerId: actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}) };
    }
    if (effect.kind === 'cc03_019_mammoth_juti') {
      return { kind: 'cc03_019_mammoth_juti', playerId: actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}) };
    }
    if (effect.kind === 'cc03_019_mammoth_last_words') {
      return { kind: 'cc03_019_mammoth_last_words', playerId: actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}) };
    }
    if (effect.kind === 'cc03_020_tony_juti') {
      return { kind: 'cc03_020_tony_juti', playerId: actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}) };
    }
    if (effect.kind === 'cc03_044_bkk_moon') {
      return { kind: 'cc03_044_bkk_moon', playerId: actorId, targetId: targetInstanceIds[targetIndex++] ?? '', ...(sourceInstanceId ? { sourceInstanceId } : {}) };
    }
    if (effect.kind === 'bt01_042_ricky_counterfeiter') {
      const explicitTargetId = targetInstanceIds[targetIndex++];
      return { kind: 'bt01_042_ricky_counterfeiter', playerId: actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}), ...(explicitTargetId ? { targetId: explicitTargetId } : {}) };
    }
    if (effect.kind === 'bt10_038_attack_banish_top2') {
      const opponentId = state?.battleContext?.targetPlayerId ??
        state?.playerOrder.find(id => id !== actorId && !(state.eliminatedPlayerIds ?? []).includes(id));
      return {
        kind: 'bt10_038_attack_banish_top2',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(opponentId ? { targetPlayerId: opponentId } : {})
      };
    }
    if (effect.kind === 'bt06_022_hell_summon') {
      return {
        kind: 'bt06_022_hell_summon',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds.length ? { sacrificeIds: costInstanceIds } : {})
      };
    }
    if (effect.kind === 'cc02_002_hell_summon') {
      return {
        kind: 'cc02_002_hell_summon',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'prmo_114_hand_summon') {
      return {
        kind: 'prmo_114_hand_summon',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        costInstanceIds
      };
    }
    if (effect.kind === 'bt06_023_sac_mill_summon_bank') {
      return {
        kind: 'bt06_023_sac_mill_summon_bank',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { preferredSummonId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt10_021_modal_search') {
      return {
        kind: 'bt10_021_modal_search',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt07_058_bank_portal') {
      return {
        kind: 'bt07_058_bank_portal',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt12_056_discard_all_draw') {
      return { kind: 'bt12_056_discard_all_draw' };
    }
    if (effect.kind === 'sl02_003_attack_discard') {
      const opponentId = state?.battleContext?.targetPlayerId ??
        state?.playerOrder.find(id => id !== actorId && !(state.eliminatedPlayerIds ?? []).includes(id));
      return {
        kind: 'sl02_003_attack_discard',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(opponentId ? { targetPlayerId: opponentId } : {})
      };
    }
    if (effect.kind === 'cc02_035_ecycle') {
      return {
        kind: 'cc02_035_ecycle',
        playerId: actorId,
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt12_017_juti') {
      return {
        kind: 'bt12_017_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { targetAvatarId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt12_016_hitter_summon') {
      return {
        kind: 'bt12_016_hitter_summon',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt12_065_himlein_redirect') {
      return {
        kind: 'bt12_065_himlein_redirect',
        playerId: actorId,
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'bt09_032_wendigo_hand_summon') {
      return {
        kind: 'bt09_032_wendigo_hand_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt09_032_wendigo_wipe') {
      return {
        kind: 'bt09_032_wendigo_wipe',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'rm01_021_manao_hand_summon') {
      return {
        kind: 'rm01_021_manao_hand_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(costInstanceIds.length > 0 ? { paymentIds: costInstanceIds } : {})
      };
    }
    if (effect.kind === 'mango_last_words_to_magic_zone') {
      return {
        kind: 'mango_last_words_to_magic_zone',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt10_040_juti') {
      return {
        kind: 'bt10_040_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt10_041_end_phase') {
      return {
        kind: 'bt10_041_end_phase',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt10_063_mango_roots') {
      return {
        kind: 'bt10_063_mango_roots',
        playerId: actorId,
        targetId: targetInstanceIds[targetIndex++] ?? '',
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt11_070_mango_land_recover') {
      return {
        kind: 'bt11_070_mango_land_recover',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt12_046_juti') {
      return {
        kind: 'bt12_046_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt12_047_attack_wake') {
      return {
        kind: 'bt12_047_attack_wake',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'cc01_050_sd_plaza') {
      return {
        kind: 'cc01_050_sd_plaza',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'cc03_021_hand_summon') {
      return {
        kind: 'cc03_021_hand_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        costMagicZoneIds: [...costInstanceIds]
      };
    }
    if (effect.kind === 'prmo_140_magic_zone_summon') {
      return {
        kind: 'prmo_140_magic_zone_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        costMagicZoneIds: [...costInstanceIds]
      };
    }
    if (effect.kind === 'prmo_140_juti') {
      return {
        kind: 'prmo_140_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'prmo_140_summon_from_magic_zone') {
      return {
        kind: 'prmo_140_summon_from_magic_zone',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        targetInstanceId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'prmo_153_juti') {
      return {
        kind: 'prmo_153_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { targetAvatarId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt02_006_rich_man_negate') {
      return {
        kind: 'bt02_006_rich_man_negate',
        sourceInstanceId: sourceInstanceId ?? '',
        playerId: actorId,
        ...(costInstanceIds[0] ? { giveCardId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt03_057_expensive_kingdom_search') {
      return {
        kind: 'bt03_057_expensive_kingdom_search',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt10_003_modal_search') {
      return {
        kind: 'bt10_003_modal_search',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt10_003_unite_buff') {
      return {
        kind: 'bt10_003_unite_buff',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt10_013_juti') {
      return {
        kind: 'bt10_013_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt10_013_unite_summon') {
      return {
        kind: 'bt10_013_unite_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt10_032_hell_summon') {
      return {
        kind: 'bt10_032_hell_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt10_047_unite_wake') {
      return {
        kind: 'bt10_047_unite_wake',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'rm01_011_juti') {
      return {
        kind: 'rm01_011_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'rm01_011_mod_scout_mill') {
      return {
        kind: 'rm01_011_mod_scout_mill',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'cc03_049_on_equip_destroy_magic') {
      return {
        kind: 'cc03_049_on_equip_destroy_magic',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_049_attack_discard2_wake') {
      return {
        kind: 'cc03_049_attack_discard2_wake',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        discardInstanceIds: costInstanceIds
      };
    }
    if (effect.kind === 'kd04_017_micro_plaza_search') {
      return {
        kind: 'kd04_017_micro_plaza_search',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { discardInstanceId: costInstanceIds[0] } : {}),
        ...(targetInstanceIds[targetIndex] ? { deckTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'kd04_004_proto_migraine_evolve') {
      return {
        kind: 'kd04_004_proto_migraine_evolve',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { deckTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_004_hand_summon_attach_mod') {
      return {
        kind: 'cc03_004_hand_summon_attach_mod',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_004_battle_start_evolve') {
      return {
        kind: 'cc03_004_battle_start_evolve',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { hellTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc01_045_shop_rule') {
      return {
        kind: 'cc01_045_shop_rule',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'kd04_001_critical_migraine_modal') {
      return {
        kind: 'kd04_001_critical_migraine_modal',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        banishInstanceIds: costInstanceIds
      };
    }
    if (effect.kind === 'kd04_012_grant_battle_all') {
      return {
        kind: 'kd04_012_grant_battle_all',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'kd04_012_hell_exile_attach_mods') {
      return {
        kind: 'kd04_012_hell_exile_attach_mods',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt10_031_modal') {
      return {
        kind: 'bt10_031_modal',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(costInstanceIds[0] ? { exileMagicZoneId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt07_027_bgn_juti') {
      return {
        kind: 'bt07_027_bgn_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt12_042_juti_equip') {
      return {
        kind: 'bt12_042_juti_equip',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt07_061_end_show_bounce') {
      return {
        kind: 'bt07_061_end_show_bounce',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'cc01_046_zero_base_power') {
      return {
        kind: 'cc01_046_zero_base_power',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        targetId: targetInstanceIds[targetIndex++] ?? ''
      };
    }
    if (effect.kind === 'bt02_043_rps_destroy') {
      return {
        kind: 'bt02_043_rps_destroy',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'cc03_001_shiva_juti') {
      return {
        kind: 'cc03_001_shiva_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds[targetIndex] ? { summonTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_001_shiva_destroy_and_buff') {
      return {
        kind: 'cc03_001_shiva_destroy_and_buff',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { destroyTargetId: targetInstanceIds[targetIndex++] } : {}),
        ...(targetInstanceIds[targetIndex] ? { buffTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_003_indra_field_scout') {
      return {
        kind: 'cc03_003_indra_field_scout',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { banishId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'cc03_003_indra_hell_end') {
      return {
        kind: 'cc03_003_indra_hell_end',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { recoverTargetId: targetInstanceIds[targetIndex++] } : {}),
        ...(targetInstanceIds[targetIndex] ? { discardTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt10_001_ganesha_negate') {
      return {
        kind: 'bt10_001_ganesha_negate',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(costInstanceIds[0] ? { sacrificeAvatarId: costInstanceIds[0] } : {})
      };
    }
    if (effect.kind === 'bt09_001_shiva_wheelchair_summon') {
      return {
        kind: 'bt09_001_shiva_wheelchair_summon',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { hellShivaId: targetInstanceIds[targetIndex++] } : {}),
        ...(targetInstanceIds[targetIndex] ? { debuffTargetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'cc03_042_equivalent_exchange') {
      return {
        kind: 'cc03_042_equivalent_exchange',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(targetInstanceIds.length >= 2 ? { selectedIds: targetInstanceIds.slice(0, 2) } : {})
      };
    }
    if (effect.kind === 'bt06_004_naga_match_power') {
      return {
        kind: 'bt06_004_naga_match_power',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt07_001_flip_own_life_activate') {
      return {
        kind: 'bt07_001_flip_own_life_activate',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'bt05_004_tristan_destroy_field') {
      return {
        kind: 'bt05_004_tristan_destroy_field',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'bt05_014_lancelot_juti') {
      return {
        kind: 'bt05_014_lancelot_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'rm01_006_arthur_juti') {
      return {
        kind: 'rm01_006_arthur_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt10_057_one_two_two') {
      return {
        kind: 'bt10_057_one_two_two',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt01_020_shrine_juti') {
      return {
        kind: 'bt01_020_shrine_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt03_044_pee_shrine') {
      return {
        kind: 'bt03_044_pee_shrine',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'cc01_007_end_street_juti') {
      return {
        kind: 'cc01_007_end_street_juti',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? ''
      };
    }
    if (effect.kind === 'cc01_014_wutatu_equip') {
      return {
        kind: 'cc01_014_wutatu_equip',
        playerId: actorId,
        sourceInstanceId: sourceInstanceId ?? '',
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'prmo_059_beam') {
      return {
        kind: 'prmo_059_beam',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds[0] ? { costInstanceId: costInstanceIds[0] } : {}),
        ...(targetInstanceIds[targetIndex] ? { targetId: targetInstanceIds[targetIndex++] } : {})
      };
    }
    if (effect.kind === 'sd02_016_very_fat_man') {
      return {
        kind: 'sd02_016_very_fat_man',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        ...(costInstanceIds.length > 0 ? { costInstanceIds } : {})
      };
    }
    if (effect.kind === 'bt09_012_handsome_kui_juti') {
      return {
        kind: 'bt09_012_handsome_kui_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt09_013_handsome_hall_juti') {
      return {
        kind: 'bt09_013_handsome_hall_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'bt09_014_handsome_nai_juti') {
      return {
        kind: 'bt09_014_handsome_nai_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'ody1_026_ricky_friend_juti') {
      return {
        kind: 'ody1_026_ricky_friend_juti',
        playerId: actorId,
        ...(sourceInstanceId ? { sourceInstanceId } : {})
      };
    }
    if (effect.kind === 'guess_top_deck_police') {
      const opponentId = state?.playerOrder.find(id => id !== actorId && !(state.eliminatedPlayerIds ?? []).includes(id)) ?? actorId;
      const isBt07034 = effect.variant === 'BT07_034';
      return {
        kind: 'guess_top_deck',
        casterPlayerId: actorId,
        targetPlayerId: opponentId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        sourceCardName: isBt07034 ? 'ตำรวจนอกเครื่องแบบ ไซเฮย์' : 'ตำรวจไฟแรง เอนโว่',
        scoutCount: 1,
        onMatchEffects: isBt07034
          ? [
              { kind: 'summon_from_hand', playerId: actorId, instanceId: sourceInstanceId ?? '' },
              { kind: 'send_to_hell', targetId: '__SCOUTED_TOP_CARD__' }
            ]
          : [
              { kind: 'destroy_avatar', targetId: targetInstanceIds[targetIndex++] ?? '__BATTLE_TARGET__' },
              { kind: 'send_to_hell', targetId: '__SCOUTED_TOP_CARD__' }
            ],
        onMissEffects: isBt07034
          ? [{ kind: 'discard_cards', playerId: actorId, count: 1, instanceIds: [sourceInstanceId ?? ''] }]
          : []
      };
    }
    if (effect.kind === 'search_deck_to_hand') {
      const instanceIds = targetInstanceIds.slice(targetIndex, targetIndex + effect.count);
      targetIndex += effect.count;
      return { kind: 'search_to_hand', playerId: actorId, instanceIds, name: effect.name.value,
        matching: effect.name.matching, cardType: effect.cardType, shuffle: effect.shuffle };
    }
    if (effect.kind === 'recover_from_hell') {
      const instanceIds = targetInstanceIds.slice(targetIndex, targetIndex + effect.count);
      targetIndex += effect.count;
      const hellOwnerId = effect.fromOpponentHell
        ? (state?.playerOrder.find(id => id !== actorId && (instanceIds.length === 0 || state.players[id]?.hell.some(c => c.instanceId === instanceIds[0]))) ??
          state?.playerOrder.find(id => id !== actorId) ?? actorId)
        : actorId;
      return { kind: 'recover_from_hell', playerId: hellOwnerId, instanceIds, count: effect.count, destination: effect.destination,
        cardType: effect.cardType,
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...(effect.gemAtLeast !== undefined ? { gemAtLeast: effect.gemAtLeast } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {}),
        ...(effect.excludeOnlyOne ? { excludeOnlyOne: true } : {}),
        ...(effect.destinationPlayerId === 'self' ? { destinationPlayerId: actorId } : {}),
        ...(effect.renameTo ? { renameTo: effect.renameTo } : {}),
        ...(effect.setSymbolTo ? { setSymbolTo: effect.setSymbolTo } : {}),
        ...(effect.name ? { names: [effect.name, ...(effect.alternateNames ?? [])].map(reference => ({ value: reference.value, matching: reference.matching })) } : {}) };
    }
    if (effect.kind === 'summon_from_hell') return {
      kind: 'summon_from_hell', playerId: actorId, instanceId: targetInstanceIds[targetIndex++] ?? '', rested: effect.rested,
      cardType: 'Avatar', ...(effect.name ? { names: [{ value: effect.name.value, matching: effect.name.matching }] } : {}),
      ...(effect.symbol ? { symbol: effect.symbol } : {}), ...(effect.powerAtMost !== undefined ? { powerAtMost: effect.powerAtMost } : {})
    };
    const targetId = 'target' in effect && effect.target === 'source_avatar' ? sourceInstanceId ?? '' : targetInstanceIds[targetIndex++] ?? '';
    if (effect.kind === 'set_power') return {
      kind: 'set_power', targetId, value: effect.value,
      layer: effect.duration === 'END_OF_BATTLE' || effect.duration === 'END_OF_ATTACK' ? 4 : 1,
      expiresAt: effect.duration === 'NEXT_DRAW_PHASE' ? 'DRAW_PHASE' : effect.duration === 'END_OF_BATTLE' || effect.duration === 'END_OF_ATTACK' ? 'END_OF_BATTLE' : 'END_OF_TURN'
    };
    if (effect.kind === 'change_symbol') return {
      kind: 'change_symbol', targetId, symbol: effect.symbol,
      layer: 1,
      expiresAt: effect.duration === 'NEXT_DRAW_PHASE' ? 'DRAW_PHASE' : effect.duration === 'END_OF_BATTLE' || effect.duration === 'END_OF_ATTACK' ? 'END_OF_BATTLE' : 'END_OF_TURN'
    };
    if (effect.kind === 'modify_power') {
      lastAvatarTargetId = targetId;
      return {
        kind: 'modify_power', targetId, amount: effect.amount,
      layer: effect.duration === 'END_OF_BATTLE' || effect.duration === 'END_OF_ATTACK' ? 4 : 1,
      ...(effect.duration === 'PERMANENT' ? { permanent: true } : { expiresAt: effect.duration === 'NEXT_DRAW_PHASE' ? 'DRAW_PHASE' : effect.duration === 'END_OF_BATTLE' || effect.duration === 'END_OF_ATTACK' ? 'END_OF_BATTLE' : 'END_OF_TURN' })
      };
    }
  });
}

/** Compile only a complete, supported clause; callers provide concrete choices explicitly. */
export function toEffectPlan(
  clause: ParsedCardTextClause,
  actorId: string,
  costInstanceIds: string[] = [],
  state?: GameState,
  targetInstanceIds: string[] = [],
  sourceInstanceId?: string
): EffectPlan | null {
  if (clause.unresolved.length || clause.effects.length === 0) return null;
  const sourceBound = (effect: CardTextEffect): boolean =>
    ('target' in effect && effect.target === 'source_avatar' && !!sourceInstanceId) ||
    (effect.kind === 'grant_keyword' && effect.target === 'all_own_avatars') ||
    effect.kind === 'schedule_delayed_self_summon' || effect.kind === 'destroy_magic_or_land_card' ||
    effect.kind === 'suppress_ready_after_attack' ||
    effect.kind === 'reset_both_hands_and_draw' ||
    (effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'ALL_FIELD') ||
    effect.kind === 'hospital_recover_from_hell' ||
    effect.kind === 'survival_book_summon' ||
    effect.kind === 'apply_alien_restriction_emblem' ||
    effect.kind === 'bt09_020_hand_summon' ||
    effect.kind === 'bt06_014_last_words_send_servant' ||
    effect.kind === 'kd01_015_choice' ||
    effect.kind === 'kd04_020_battle_mod_recover' ||
    effect.kind === 'equip_from_hell_to_self' ||
    effect.kind === 'modify_power_if_battling_color' ||
    effect.kind === 'bt09_026_black_cat_ability' ||
    effect.kind === 'bt11_003_negate_opponent_ability' ||
    effect.kind === 'modify_power_per_named_avatar' ||
    effect.kind === 'equip_self_from_hell' ||
    effect.kind === 'change_battle_opponent_color' ||
    effect.kind === 'bt11_024_penguin_hut_end_turn' ||
    effect.kind === 'bt11_064_evolve_sir_nat' ||
    effect.kind === 'cc02_011_tutankhamun_juti' ||
    effect.kind === 'bt02_012_jack_juti' ||
    effect.kind === 'bt07_028_wake_self' ||
    effect.kind === 'kd02_001_hand_summon' ||
    effect.kind === 'kd02_001_board_wipe' ||
    effect.kind === 'kd02_002_lilith_recover' ||
    effect.kind === 'kd02_005_doctor_juti' ||
    effect.kind === 'kd02_006_attack_mill' ||
    effect.kind === 'kd02_014_blood_pact' ||
    effect.kind === 'kd02_020_hell_gate' ||
    effect.kind === 'virus_summon_from_dark_dimension' ||
    effect.kind === 'bt11_020_blaster_last_words' ||
    effect.kind === 'bt11_021_trojan_summon' ||
    effect.kind === 'bt11_022_creeper_attack' ||
    effect.kind === 'bt11_059_install_drive' ||
    effect.kind === 'bt11_069_malware_zone' ||
    effect.kind === 'bt09_030_lapine_hell_activate' ||
    effect.kind === 'bt09_031_lucene_copy_magic' ||
    effect.kind === 'bt06_049_generals_secret_plan' ||
    effect.kind === 'bt08_039_rotc_king_scout' ||
    effect.kind === 'bt05_074_free_summon_cost4' ||
    effect.kind === 'bt05_059_black_code' ||
    effect.kind === 'super_air_plane_summon' ||
    effect.kind === 'cc03_019_mammoth_juti' ||
    effect.kind === 'cc03_019_mammoth_last_words' ||
    effect.kind === 'cc03_020_tony_juti' ||
    effect.kind === 'declare_alternative_win' ||
    effect.kind === 'guess_top_deck_police' ||
    effect.kind === 'bt10_038_attack_banish_top2' ||
    effect.kind === 'bt06_022_hell_summon' ||
    effect.kind === 'cc02_002_hell_summon' ||
    effect.kind === 'prmo_114_hand_summon' ||
    effect.kind === 'bt06_023_sac_mill_summon_bank' ||
    effect.kind === 'bt10_021_modal_search' ||
    effect.kind === 'bt07_058_bank_portal' ||
    effect.kind === 'bt12_056_discard_all_draw' ||
    effect.kind === 'sl02_003_attack_discard' ||
    effect.kind === 'cc02_035_ecycle' ||
    effect.kind === 'bt12_017_juti' ||
    effect.kind === 'bt12_016_hitter_summon' ||
    effect.kind === 'bt12_065_himlein_redirect' ||
    effect.kind === 'bt09_032_wendigo_hand_summon' ||
    effect.kind === 'bt09_032_wendigo_wipe' ||
    effect.kind === 'rm01_021_manao_hand_summon' ||
    effect.kind === 'mango_last_words_to_magic_zone' ||
    effect.kind === 'bt10_040_juti' ||
    effect.kind === 'bt10_041_end_phase' ||
    effect.kind === 'bt10_063_mango_roots' ||
    effect.kind === 'bt11_070_mango_land_recover' ||
    effect.kind === 'bt12_046_juti' ||
    effect.kind === 'bt12_047_attack_wake' ||
    effect.kind === 'cc01_050_sd_plaza' ||
    effect.kind === 'cc03_021_hand_summon' ||
    effect.kind === 'prmo_140_magic_zone_summon' ||
    effect.kind === 'prmo_140_juti' ||
    effect.kind === 'prmo_140_summon_from_magic_zone' ||
    effect.kind === 'prmo_153_juti' ||
    effect.kind === 'bt02_006_rich_man_negate' ||
    effect.kind === 'bt03_057_expensive_kingdom_search' ||
    effect.kind === 'bt10_003_modal_search' ||
    effect.kind === 'bt10_003_unite_buff' ||
    effect.kind === 'bt10_013_juti' ||
    effect.kind === 'bt10_013_unite_summon' ||
    effect.kind === 'bt10_032_hell_summon' ||
    effect.kind === 'bt10_047_unite_wake' ||
    effect.kind === 'rm01_011_juti' ||
    effect.kind === 'rm01_011_mod_scout_mill' ||
    effect.kind === 'cc03_049_on_equip_destroy_magic' ||
    effect.kind === 'cc03_049_attack_discard2_wake' ||
    effect.kind === 'kd04_017_micro_plaza_search' ||
    effect.kind === 'kd04_004_proto_migraine_evolve' ||
    effect.kind === 'cc03_004_hand_summon_attach_mod' ||
    effect.kind === 'cc03_004_battle_start_evolve' ||
    effect.kind === 'cc01_045_shop_rule' ||
    effect.kind === 'kd04_001_critical_migraine_modal' ||
    effect.kind === 'kd04_012_grant_battle_all' ||
    effect.kind === 'kd04_012_hell_exile_attach_mods' ||
    effect.kind === 'bt10_031_modal' ||
    effect.kind === 'bt07_027_bgn_juti' ||
    effect.kind === 'bt12_042_juti_equip' ||
    effect.kind === 'bt02_043_rps_destroy' ||
    effect.kind === 'cc03_001_shiva_juti' ||
    effect.kind === 'cc03_001_shiva_destroy_and_buff' ||
    effect.kind === 'cc03_003_indra_field_scout' ||
    effect.kind === 'cc03_003_indra_hell_end' ||
    effect.kind === 'bt10_001_ganesha_negate' ||
    effect.kind === 'bt09_001_shiva_wheelchair_summon' ||
    effect.kind === 'cc03_042_equivalent_exchange' ||
    effect.kind === 'bt06_004_naga_match_power' ||
    effect.kind === 'bt07_001_flip_own_life_activate' ||
    effect.kind === 'bt05_004_tristan_destroy_field' ||
    effect.kind === 'bt05_014_lancelot_juti' ||
    effect.kind === 'rm01_006_arthur_juti' ||
    effect.kind === 'bt10_057_one_two_two' ||
    effect.kind === 'bt01_020_shrine_juti' ||
    effect.kind === 'bt03_044_pee_shrine' ||
    effect.kind === 'cc01_007_end_street_juti' ||
    effect.kind === 'cc01_014_wutatu_equip' ||
    effect.kind === 'prmo_059_beam' ||
    effect.kind === 'sd02_016_very_fat_man' ||
    effect.kind === 'bt09_012_handsome_kui_juti' ||
    effect.kind === 'bt09_013_handsome_hall_juti' ||
    effect.kind === 'bt09_014_handsome_nai_juti' ||
    effect.kind === 'ody1_026_ricky_friend_juti' ||
    ((effect.kind === 'prevent_avatar_destruction' || effect.kind === 'sd06_014_go_monty' || effect.kind === 'bt11_060_hijack_react' || effect.kind === 'bt01_042_ricky_counterfeiter' || effect.kind === 'bt07_061_end_show_bounce') && targetInstanceIds.length === 0);
  const requiredBindings = clause.effects.reduce((total, effect) => total +
    (effect.kind === 'return_to_deck' || effect.kind === 'search_deck_to_hand' || effect.kind === 'recover_from_hell' ? effect.count :
      sourceBound(effect) ? 0 :
      effect.kind === 'destroy_avatar' && effect.target === 'event_subject' && targetInstanceIds.length === 0 ? 0 :
      effect.kind === 'bounce_from_magic_zone' && targetInstanceIds.length === 0 ? 0 :
      effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' || effect.kind === 'change_control' || effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar' || effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct' || effect.kind === 'sacrifice_avatar' || effect.kind === 'summon_from_hell' || effect.kind === 'grant_keyword' || effect.kind === 'relocate_to_magic_zone' || effect.kind === 'swap_cost_power' || effect.kind === 'bounce_from_magic_zone' || effect.kind === 'gal_capture_opponent_avatar' || effect.kind === 'summon_servant_from_magic_zone' || effect.kind === 'bt09_061_watch_battle_win' || effect.kind === 'bt11_057_shining_world' || effect.kind === 'prevent_avatar_destruction' || effect.kind === 'sd06_014_go_monty' || effect.kind === 'bt11_060_hijack_react' || effect.kind === 'cc01_019_silent_lieutenant_lock' || effect.kind === 'cc03_044_bkk_moon' || effect.kind === 'bt01_042_ricky_counterfeiter' || (effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'SINGLE') ? 1 : 0), 0);
  const supportsPendingHellChoice = clause.effects.length === 1 &&
    (clause.effects[0].kind === 'recover_from_hell' || clause.effects[0].kind === 'summon_from_hell' || clause.effects[0].kind === 'hospital_recover_from_hell') &&
    targetInstanceIds.length === 0;
  const supportsPendingDeckSearch = clause.effects.length === 1 &&
    clause.effects[0].kind === 'search_deck_to_hand' &&
    targetInstanceIds.length === 0;
  const allowFlexibleTargets = clause.effects.some(effect =>
    effect.kind === 'bt09_020_hand_summon' || effect.kind === 'survival_book_summon' ||
    effect.kind === 'hospital_recover_from_hell' ||
    effect.kind === 'kd01_015_choice' || effect.kind === 'kd04_020_battle_mod_recover' ||
    effect.kind === 'bt06_014_last_words_send_servant' ||
    effect.kind === 'equip_from_hell_to_self' || effect.kind === 'equip_self_from_hell' ||
    effect.kind === 'bt11_057_shining_world' || effect.kind === 'bt11_064_evolve_sir_nat' ||
    effect.kind === 'cc02_011_tutankhamun_juti' || effect.kind === 'bt09_026_black_cat_ability' ||
    effect.kind === 'bt11_003_negate_opponent_ability' ||
    effect.kind === 'bt02_006_rich_man_negate' ||
    effect.kind === 'bt02_012_jack_juti' || effect.kind === 'kd02_002_lilith_recover' ||
    effect.kind === 'kd02_005_doctor_juti' || effect.kind === 'kd02_020_hell_gate' ||
    effect.kind === 'bt11_020_blaster_last_words' || effect.kind === 'bt11_021_trojan_summon' ||
    effect.kind === 'bt11_022_creeper_attack' || effect.kind === 'bt11_059_install_drive' ||
    effect.kind === 'bt11_060_hijack_react' || effect.kind === 'bt09_030_lapine_hell_activate' ||
    effect.kind === 'bt09_031_lucene_copy_magic' || effect.kind === 'bt06_049_generals_secret_plan' ||
    effect.kind === 'bt08_039_rotc_king_scout' || effect.kind === 'bt05_074_free_summon_cost4' ||
    effect.kind === 'bt01_042_ricky_counterfeiter' ||
    effect.kind === 'bt06_023_sac_mill_summon_bank' ||
    effect.kind === 'bt12_065_himlein_redirect' ||
    effect.kind === 'bt10_063_mango_roots' ||
    effect.kind === 'bt11_070_mango_land_recover' ||
    effect.kind === 'bt12_046_juti' ||
    effect.kind === 'prmo_140_summon_from_magic_zone' ||
    effect.kind === 'prmo_153_juti' ||
    effect.kind === 'rm01_011_juti' ||
    effect.kind === 'cc03_049_on_equip_destroy_magic' ||
    effect.kind === 'kd04_017_micro_plaza_search' ||
    effect.kind === 'kd04_004_proto_migraine_evolve' ||
    effect.kind === 'cc03_004_hand_summon_attach_mod' ||
    effect.kind === 'cc03_004_battle_start_evolve' ||
    effect.kind === 'cc01_045_shop_rule' ||
    effect.kind === 'kd04_001_critical_migraine_modal' ||
    effect.kind === 'kd04_012_grant_battle_all' ||
    effect.kind === 'kd04_012_hell_exile_attach_mods' ||
    effect.kind === 'bt10_031_modal' ||
    effect.kind === 'bt07_027_bgn_juti' ||
    effect.kind === 'bt12_042_juti_equip' ||
    effect.kind === 'bt07_061_end_show_bounce' ||
    effect.kind === 'cc01_046_zero_base_power' ||
    effect.kind === 'bt02_043_rps_destroy' ||
    effect.kind === 'cc03_001_shiva_juti' ||
    effect.kind === 'cc03_001_shiva_destroy_and_buff' ||
    effect.kind === 'cc03_003_indra_field_scout' ||
    effect.kind === 'cc03_003_indra_hell_end' ||
    effect.kind === 'bt10_001_ganesha_negate' ||
    effect.kind === 'bt09_001_shiva_wheelchair_summon' ||
    effect.kind === 'cc03_042_equivalent_exchange' ||
    effect.kind === 'bt06_004_naga_match_power' ||
    effect.kind === 'bt07_001_flip_own_life_activate' ||
    effect.kind === 'bt05_004_tristan_destroy_field' ||
    effect.kind === 'bt05_014_lancelot_juti' ||
    effect.kind === 'rm01_006_arthur_juti' ||
    effect.kind === 'bt10_057_one_two_two' ||
    effect.kind === 'bt01_020_shrine_juti' ||
    effect.kind === 'bt03_044_pee_shrine' ||
    effect.kind === 'cc01_007_end_street_juti' ||
    effect.kind === 'cc01_014_wutatu_equip' ||
    effect.kind === 'prmo_059_beam' ||
    effect.kind === 'sd02_016_very_fat_man' ||
    effect.kind === 'bt09_012_handsome_kui_juti' ||
    effect.kind === 'bt09_013_handsome_hall_juti' ||
    effect.kind === 'bt09_014_handsome_nai_juti' ||
    effect.kind === 'ody1_026_ricky_friend_juti'
  );
  if ((!supportsPendingHellChoice && !supportsPendingDeckSearch && !allowFlexibleTargets && targetInstanceIds.length !== requiredBindings) || new Set(targetInstanceIds).size !== targetInstanceIds.length) return null;
  if (requiredBindings > 0 && !supportsPendingHellChoice && !supportsPendingDeckSearch) {
    if (!state) return null;
    const selector = clause.selector;
    let bindingIndex = 0;
    for (const effect of clause.effects) {
      if (sourceBound(effect) ||
        (effect.kind === 'destroy_avatar' && effect.target === 'event_subject' && targetInstanceIds.length === 0) ||
        (effect.kind === 'bounce_from_magic_zone' && targetInstanceIds.length === 0)) continue;
      if (effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' || effect.kind === 'change_control' || effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar' || effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct' || effect.kind === 'return_to_deck' || effect.kind === 'sacrifice_avatar' || effect.kind === 'recover_from_hell' || effect.kind === 'summon_from_hell' || effect.kind === 'grant_keyword' || effect.kind === 'relocate_to_magic_zone' || effect.kind === 'swap_cost_power' || effect.kind === 'bounce_from_magic_zone' || effect.kind === 'gal_capture_opponent_avatar' || effect.kind === 'summon_servant_from_magic_zone' || effect.kind === 'bt09_061_watch_battle_win' || effect.kind === 'bt01_042_ricky_counterfeiter' || (effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'SINGLE')) {
        const targetCount = effect.kind === 'return_to_deck' || effect.kind === 'recover_from_hell' ? effect.count : 1;
        const targetIds = targetInstanceIds.slice(bindingIndex, bindingIndex + targetCount);
        bindingIndex += targetCount;
        const fieldAndPrivateCards = Object.values(state.players).flatMap(player => [...player.avatarZone, ...player.constructZone, ...player.magicZone, ...player.hand, ...player.hell, ...player.deck, ...player.lifeDeck]);
        const requiredType = effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct' ? 'Construct' : effect.kind === 'recover_from_hell' ? effect.cardType : effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar' || effect.kind === 'sacrifice_avatar' || effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' || effect.kind === 'change_control' || effect.kind === 'summon_from_hell' || effect.kind === 'grant_keyword' || effect.kind === 'relocate_to_magic_zone' || effect.kind === 'swap_cost_power' || effect.kind === 'bounce_from_magic_zone' || effect.kind === 'gal_capture_opponent_avatar' || effect.kind === 'summon_servant_from_magic_zone' || effect.kind === 'bt09_061_watch_battle_win' || effect.kind === 'blank_avatar_abilities' || effect.kind === 'bt01_042_ricky_counterfeiter' ? 'Avatar' : undefined;
        const targets = targetIds.map(targetId => fieldAndPrivateCards.find(card => card.instanceId === targetId));
        const matchesZoneSelector = (targetId: string) => {
          if (!selector?.zones.length) return true;
          const zone = state.playerOrder.flatMap(playerId => {
            const player = state.players[playerId];
            if (!player) return [];
            return (['avatarZone', 'constructZone', 'magicZone', 'hell', 'deck', 'hand', 'lifeDeck'] as const)
              .filter(zoneName => player[zoneName].some(card => card.instanceId === targetId));
          })[0];
          const specificLabel: CardTextZone | undefined = zone === 'avatarZone' ? 'Avatar Zone'
            : zone === 'constructZone' ? 'Construct Zone' : zone === 'magicZone' ? 'Magic Zone' : undefined;
          const zoneLabel: CardTextZone | undefined = specificLabel ?? (zone === 'hell' ? 'ในนรก' : zone === 'deck' ? 'จาก Deck' : zone === 'hand' ? 'บนมือ' : zone === 'lifeDeck' ? 'LIFE' : undefined);
          if (!zoneLabel) return false;
          // "บนสนาม" matches any field zone; a specific Zone label matches only that zone.
          return selector.zones.includes(zoneLabel) || (!specificLabel && selector.zones.includes('บนสนาม')) ||
            (!!specificLabel && selector.zones.includes('บนสนาม'));
        };
        const keywordMatches = (target: NonNullable<ReturnType<typeof targets.find>>) =>
          !selector?.keywords?.length || selector.keywords.some(keyword =>
            (target.card.mainEffect ?? '').includes(keyword) || (target.keywordGrants ?? []).some(grant => grant.keyword === keyword) ||
            (target.grantedKeywords ?? []).includes(keyword));
        if (targets.some((target, index) => !target || (requiredType && target.card.type !== requiredType) || (selector?.cardTypes.length && !selector.cardTypes.includes(target.card.type)) ||
          (selector?.symbol !== undefined && !avatarHasSymbol(target, selector.symbol)) ||
          (selector?.name && effect.kind !== 'recover_from_hell' && !matchesCardName(target.nameOverride ?? target.card.name, selector.name, parseCardNameRules(target.card))) ||
          (selector?.cost && (selector.cost.comparison === 'at_most' ? target.card.cost > selector.cost.value : target.card.cost < selector.cost.value)) ||
          (selector?.rested !== undefined && target.isRested !== selector.rested) ||
          !keywordMatches(target!) ||
          !(['recover_from_hell', 'summon_from_hell'].includes(effect.kind) || matchesZoneSelector(targetIds[index])) ||
          (selector?.controller === 'self' && target.controllerId !== actorId) ||
          (selector?.controller === 'opponent' && target.controllerId === actorId) ||
          (effect.kind === 'sacrifice_avatar' && target.controllerId !== actorId))) return null;
        if (effect.kind === 'recover_from_hell' || effect.kind === 'summon_from_hell') {
          const hellPool = effect.kind === 'recover_from_hell' && effect.fromOpponentHell
            ? state.playerOrder.filter(id => id !== actorId).flatMap(id => state.players[id]?.hell ?? [])
            : (state.players[actorId]?.hell ?? []);
          if (targetIds.some(targetId => {
            const card = hellPool.find(item => item.instanceId === targetId);
            const references = effect.name ? [effect.name, ...(effect.kind === 'recover_from_hell' ? effect.alternateNames ?? [] : [])] : [];
            return !card || (references.length > 0 && !references.some(reference => matchesCardName(card.card.name, reference, parseCardNameRules(card.card))));
          })) return null;
        }
      } else if (effect.kind === 'search_deck_to_hand') {
        const player = state.players[actorId];
        const selected = targetInstanceIds.slice(bindingIndex, bindingIndex + effect.count);
        if (!player || selected.some(id => {
          const card = player.deck.find(item => item.instanceId === id);
          return !card || card.card.type !== effect.cardType || !matchesCardName(card.card.name, effect.name, parseCardNameRules(card.card));
        })) return null;
        bindingIndex += effect.count;
      }
    }
  }
  const costs: EffectCost[] = [];
  const handlerManagesDiscardCost = clause.effects.some(effect =>
    effect.kind === 'bt03_057_expensive_kingdom_search' ||
    effect.kind === 'bt10_003_modal_search' ||
    effect.kind === 'bt10_032_hell_summon' ||
    effect.kind === 'prmo_059_beam' ||
    effect.kind === 'sd02_016_very_fat_man'
  );
  if (clause.cost && !(handlerManagesDiscardCost && clause.cost.kind === 'discard_from_hand')) {
    if (costInstanceIds.length !== clause.cost.count || !state || new Set(costInstanceIds).size !== costInstanceIds.length) return null;
    const player = state.players[actorId];
    const selector = 'selector' in clause.cost ? clause.cost.selector : undefined;
    if (!player) return null;
    if (clause.cost.kind === 'discard_from_hand') {
      const selected = costInstanceIds.map(id => player.hand.find(card => card.instanceId === id));
      if (selected.some(card => !card)) return null;
      if (selector && selected.some(card => !card || (selector.cardTypes.length > 0 && !selector.cardTypes.includes(card.card.type)) ||
        (selector.symbol !== undefined && !avatarHasSymbol(card, selector.symbol)))) return null;
      costs.push({ kind: 'discard_from_hand', playerId: actorId, instanceIds: [...costInstanceIds] });
    } else if (clause.cost.kind === 'sacrifice_avatar') {
      const selected = costInstanceIds.map(id => player.avatarZone.find(card => card.instanceId === id));
      if (selected.some(card => !card || card.card.type !== 'Avatar' || card.controllerId !== actorId ||
        (selector?.cardTypes.length && !selector.cardTypes.includes(card.card.type)) ||
        (selector?.symbol && !avatarHasSymbol(card, selector.symbol)))) return null;
      costs.push(...costInstanceIds.map(instanceId => ({ kind: 'sacrifice_avatar' as const, playerId: actorId, instanceId })));
    } else return null;
  }
  const lifeEffect = clause.effects.find((effect): effect is Extract<CardTextEffect, { kind: 'flip_life' }> => effect.kind === 'flip_life');
  let targetPlayerId: string | undefined;
  if (lifeEffect) {
    if (!state) return null;
    targetPlayerId = lifeEffect.player === 'self'
      ? actorId
      : state.playerOrder.find(playerId => playerId !== actorId);
    const player = targetPlayerId ? state.players[targetPlayerId] : undefined;
    if (!player || (lifeEffect.face === 'down' && player.isCritical && !lifeEffect.allowWhileCritical) ||
      player.lifeDeck.filter(card => card.isFaceUp !== (lifeEffect.face === 'up')).length < lifeEffect.count) return null;
  }
  const conditions: EffectCondition[] = [];
  for (const condition of clause.conditions) {
    const playerId = condition.controller === 'self'
      ? actorId
      : state?.playerOrder.find(id => id !== actorId);
    if (!playerId) return null;
    if (condition.kind === 'avatar_name') conditions.push({
      kind: 'player_has_avatar', playerId, nameIncludes: condition.name.value, matching: condition.name.matching === 'EXACT_CARD_NAME' ? 'EXACT_CARD_NAME' : 'DELIMITED_WORD_SEQUENCE'
    });
    else if (condition.kind === 'avatar_symbol') conditions.push({ kind: 'player_has_avatar_symbol', playerId, symbol: condition.symbol });
    else if (condition.kind === 'hell_count') conditions.push({
      kind: 'player_hell_count', playerId, minimum: condition.minimum,
      ...(condition.cardType ? { cardType: condition.cardType } : {}),
      ...(condition.nameIncludes ? { nameIncludes: condition.nameIncludes } : {}),
      ...(condition.matching ? { matching: condition.matching } : {})
    });
    else if (condition.kind === 'zone_count') conditions.push({
      kind: 'player_zone_count', playerId, zone: condition.zone,
      comparison: condition.comparison, value: condition.value
    });
    else if (condition.kind === 'construct_name') conditions.push({
      kind: 'player_has_construct', playerId, nameIncludes: condition.name.value,
      matching: condition.name.matching === 'EXACT_CARD_NAME' ? 'EXACT_CARD_NAME' : 'DELIMITED_WORD_SEQUENCE'
    });
    else conditions.push({ kind: 'player_is_critical', playerId });
  }
  return { actorId, ...(sourceInstanceId ? { sourceInstanceId } : {}), costs, ...(conditions.length ? { conditions } : {}), effects: toEffectDefinitions(clause.effects, actorId, targetInstanceIds, targetPlayerId, sourceInstanceId, state, costInstanceIds) };
}

export function activateRegisteredCardTextAbility(
  state: GameState,
  sourceInstanceId: string,
  abilityIndex: number,
  bindings: { actorId?: string; costInstanceIds?: string[]; targetInstanceIds?: string[] } = {}
): import('./effectResolver').EffectResolution {
  const fieldCards = state.playerOrder.flatMap(playerId => {
    const player = state.players[playerId];
    return player
      ? [
          ...player.avatarZone,
          ...player.avatarZone.flatMap(avatar => avatar.attachedInstances),
          ...player.constructZone,
          ...player.magicZone
        ]
      : [];
  }).concat(state.landMagicZone ? [state.landMagicZone] : []);
  const handCards = state.playerOrder.flatMap(playerId => state.players[playerId]?.hand ?? []);
  let source = fieldCards.find(card => card.instanceId === sourceInstanceId);
  let fromHand = false;
  let fromHell = false;
  let fromDarkDimension = false;
  if (!source) {
    source = handCards.find(card => card.instanceId === sourceInstanceId);
    fromHand = !!source;
  }
  if (!source) {
    const hellCards = state.playerOrder.flatMap(playerId => state.players[playerId]?.hell ?? []);
    source = hellCards.find(card => card.instanceId === sourceInstanceId);
    fromHell = !!source;
  }
  if (!source) {
    const darkCards = state.playerOrder.flatMap(playerId => state.players[playerId]?.darkDimension ?? []);
    source = darkCards.find(card => card.instanceId === sourceInstanceId);
    fromDarkDimension = !!source;
  }
  if (!source) return { ok: false, state, logs: [], reason: 'Activated ability source card was not found' };
  const attachedHostAvatar = state.playerOrder
    .flatMap(playerId => state.players[playerId]?.avatarZone ?? [])
    .find(avatar => avatar.attachedInstances.some(att => att.instanceId === source!.instanceId));
  const isLandMagic = state.landMagicZone?.instanceId === source.instanceId;
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  // Rule Book 3.2 p.2: Land Magic Zone is shared by all players, so either player
  // can activate a Land Magic's ability during their own Main Phase.
  const actorId = bindings.actorId ?? (isLandMagic ? activePlayerId : (attachedHostAvatar?.controllerId ?? source.controllerId));
  if (!isLandMagic && actorId !== (attachedHostAvatar?.controllerId ?? source.controllerId)) {
    return { ok: false, state, logs: [], reason: 'Only the card controller can activate this ability' };
  }
  const parsedAbilities = source.registeredActivatedAbilities?.length
    ? source.registeredActivatedAbilities
    : parseCardText(source.card).clauses.filter(c => c.timing.mode === 'ACTIVATED');
  const clause = parsedAbilities[abilityIndex];
  if (!clause) return { ok: false, state, logs: [], reason: 'Activated ability is not registered on source card' };
  const fromMagicZone = state.playerOrder.some(playerId =>
    (state.players[playerId]?.magicZone ?? []).some(card => card.instanceId === source.instanceId)
  );
  const isHandActivation = /(?:^|\s)สั่งใช้\s+จาก(?:บน)?มือ/.test(clause.source) ||
    clause.effects.some(effect =>
      effect.kind === 'rm01_021_manao_hand_summon' ||
      effect.kind === 'bt09_032_wendigo_hand_summon' ||
      effect.kind === 'cc03_004_hand_summon_attach_mod' ||
      effect.kind === 'bt09_001_shiva_wheelchair_summon'
    );
  const isHellActivation = /(?:^|\s)สั่งใช้\s+จาก(?:ใน)?นรก/.test(clause.source) ||
    /อัญเชิญ\s*Avatar\s*ใบนี้จากในนรกเรา/.test(clause.source) ||
    clause.effects.some(effect =>
      effect.kind === 'kd04_012_hell_exile_attach_mods' ||
      effect.kind === 'cc03_003_indra_hell_end' ||
      effect.kind === 'equip_self_from_hell'
    );
  const isDarkDimensionActivation = /(?:^|\s)สั่งใช้\s+จากมิติมืด/.test(clause.source);
  const isMagicZoneActivation = /(?:^|\s)สั่งใช้\s+จาก(?:บน)?\s*Magic Zone/.test(clause.source);
  if (fromHand && !isHandActivation) return { ok: false, state, logs: [], reason: 'Activated ability requires card on the field' };
  if (!fromHand && isHandActivation) return { ok: false, state, logs: [], reason: 'Hand-activated ability can only be used from hand' };
  if (fromHell && !isHellActivation) return { ok: false, state, logs: [], reason: 'Activated ability requires card on the field' };
  if (!fromHell && isHellActivation) return { ok: false, state, logs: [], reason: 'Hell-activated ability can only be used from Hell' };
  if (fromDarkDimension && !isDarkDimensionActivation) return { ok: false, state, logs: [], reason: 'Activated ability requires card on the field' };
  if (!fromDarkDimension && isDarkDimensionActivation) return { ok: false, state, logs: [], reason: 'Dark Dimension ability can only be used from Dark Dimension' };
  if (fromMagicZone && source.card.type === 'Avatar' && !isMagicZoneActivation) return { ok: false, state, logs: [], reason: 'Avatar in Magic Zone can only use Magic-Zone activated abilities' };
  if (!fromMagicZone && isMagicZoneActivation) return { ok: false, state, logs: [], reason: 'Magic-Zone activated ability can only be used from Magic Zone' };
  if (!fromHand && !fromHell && !fromDarkDimension && source.card.type === 'Avatar' && ((source.abilitiesBlankedUntilTurnNumber !== undefined && source.abilitiesBlankedUntilTurnNumber >= state.turnNumber) || isAvatarLockedByArthurThisTurn(state, actorId, source))) {
    return { ok: false, state, logs: [], reason: 'Avatar has lost all abilities until end of turn' };
  }
  if (attachedHostAvatar && ((attachedHostAvatar.abilitiesBlankedUntilTurnNumber !== undefined && attachedHostAvatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber) || isAvatarLockedByArthurThisTurn(state, actorId, attachedHostAvatar))) {
    return { ok: false, state, logs: [], reason: 'Equipped Avatar has lost all abilities until end of turn' };
  }
  if (!isLandMagic && isHospitalRestrictedThisTurn(state, actorId, source.card.name)) {
    return { ok: false, state, logs: [], reason: 'Card recovered by โรงบาล cannot use abilities this turn' };
  }
  const explicitlyAnyTurn = /ในเทิร์นใครก็ได้/.test(clause.source);
  const explicitlyEndPhase = clause.timing.phase === 'END';
  const isCc03004HandSummon = clause.effects.some(effect => effect.kind === 'cc03_004_hand_summon_attach_mod');
  const isBt09001Wheelchair = clause.effects.some(effect => effect.kind === 'bt09_001_shiva_wheelchair_summon');
  const isReactiveHandWindowAbility = clause.effects.some(effect =>
    effect.kind === 'bt09_032_wendigo_hand_summon' ||
    effect.kind === 'rm01_021_manao_hand_summon' ||
    effect.kind === 'cc03_004_hand_summon_attach_mod' ||
    effect.kind === 'bt09_001_shiva_wheelchair_summon'
  );
  const explicitlyLifeAttacked = /เมื่อเราถูกโจมตี LIFE Card Zone/.test(clause.source);
  const isCc03049AttackWake = clause.effects.some(effect => effect.kind === 'cc03_049_attack_discard2_wake');
  const explicitlyBattle = /Battle Phase|ช่วง Battle Phase|ช่วงต่อสู้|หลังจากจบการต่อสู้ที่ Avatar ใบนี้โจมตี/.test(clause.source);
  const explicitlyOpponentTurn = /เทิร์นฝ่ายตรงข้าม|ในเทิร์นของฝ่ายตรงข้าม/.test(clause.source);
  const cc03004TriggerMatches = Boolean(
    isCc03004HandSummon &&
    activePlayerId !== actorId &&
    state.reactionWindow &&
    (state.reactionWindow.trigger.type === 'AVATAR_DESTROYED' || state.reactionWindow.trigger.type === 'AVATAR_DESTROYED_IN_BATTLE') &&
    state.reactionWindow.trigger.destroyedAvatars?.some(item => {
      if (item.controllerId !== actorId || !item.name.includes('ไมเกรน')) return false;
      const itemNorm = item.name.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
      const sourceNorm = (source.nameOverride ?? source.card.name).replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
      return itemNorm !== sourceNorm;
    })
  );
  const bt09001TriggerMatches = Boolean(
    isBt09001Wheelchair &&
    state.reactionWindow &&
    (state.reactionWindow.trigger.type === 'AVATAR_DESTROYED' || state.reactionWindow.trigger.type === 'AVATAR_DESTROYED_IN_BATTLE') &&
    state.reactionWindow.trigger.destroyedAvatars?.some(item =>
      item.name.includes('พระอิศวร') &&
      (state.players[actorId]?.hell ?? []).some(h => h.instanceId === item.instanceId)
    )
  );
  const timingAllowed = isCc03004HandSummon
    ? cc03004TriggerMatches
    : isBt09001Wheelchair
      ? bt09001TriggerMatches
      : (explicitlyAnyTurn || isReactiveHandWindowAbility)
        ? Boolean(state.reactionWindow)
        : explicitlyEndPhase
          ? state.currentPhase === 'END' && activePlayerId === actorId
          : isCc03049AttackWake
            ? Boolean(
                attachedHostAvatar &&
                state.currentPhase === 'BATTLE' &&
                activePlayerId === actorId &&
                state.battleContext?.attackerInstanceId === attachedHostAvatar.instanceId
              )
            : explicitlyLifeAttacked
              ? Boolean(
                  (state.battleContext?.targetType === 'LIFE' && state.battleContext.targetPlayerId === actorId) ||
                  (state.reactionWindow?.trigger.type === 'LIFE_ATTACK' &&
                    state.reactionWindow.trigger.actorId !== actorId &&
                    (!state.battleContext ||
                      (state.battleContext.targetType === 'LIFE' &&
                        (!state.battleContext.targetPlayerId || state.battleContext.targetPlayerId === actorId))))
                )
              : explicitlyOpponentTurn
                ? activePlayerId !== actorId
                : explicitlyBattle ? state.currentPhase === 'BATTLE' && activePlayerId === actorId
                  : state.currentPhase === 'MAIN' && activePlayerId === actorId;
  if (!timingAllowed) return { ok: false, state, logs: [], reason: 'Activated ability timing is not currently permitted' };
  if (
    clause.effects.some(effect => effect.kind === 'bt11_024_penguin_hut_end_turn') &&
    hasUsedOncePerGame(state, actorId, 'BT11-024')
  ) {
    return { ok: false, state, logs: [], reason: 'ใช้ความสามารถของ "เพนกวิ้น ฮัท" ไปแล้ว (จำกัด 1 ครั้งต่อเกม)' };
  }
  const player = state.players[actorId];
  if (!player) return { ok: false, state, logs: [], reason: 'Ability controller does not exist' };
  const usageKey = `${state.turnNumber}:${actorId}:${source.instanceId}:card-text:${abilityIndex}`;
  if (clause.timing.frequency === 'ONCE_PER_TURN' && state.triggerUsage?.includes(usageKey)) {
    return { ok: false, state, logs: [], reason: 'Activated ability has already been used this turn' };
  }
  const magicType = parseCardText(source.card).magicUse.abilityConsumesMagicType;
  if (magicType && !canUseMagicTypeThisTurn(player, magicType, source)) {
    return { ok: false, state, logs: [], reason: `${magicType} Magic quota has already been used this turn` };
  }
  const plan = toEffectPlan(clause, actorId, bindings.costInstanceIds, state, bindings.targetInstanceIds, source.instanceId);
  if (!plan) return { ok: false, state, logs: [], reason: 'Activated ability has unresolved costs, targets, or effects' };
  const result = resolveEffectPlan(state, plan);
  if (!result.ok) return { ...result, state };
  if (magicType && result.state.players[player.id]) {
    const usage = recordMagicTypeUsage(result.state.players[player.id], magicType, source);
    result.state = {
      ...result.state,
      players: {
        ...result.state.players,
        [player.id]: {
          ...result.state.players[player.id],
          ...usage
        }
      }
    };
  }
  if (clause.timing.frequency === 'ONCE_PER_TURN') {
    result.state.triggerUsage = [...(result.state.triggerUsage ?? []), usageKey];
  }
  return result;
}

export function effectiveMagicSubtype(parsed: CardTextAdapterResult, printedSubtype: MagicSubtype): MagicSubtype {
  return parsed.magicUse.magicSubtypeOverride ?? printedSubtype;
}

export function magicCancellationTargetType(parsed: CardTextAdapterResult): MagicSubtype | undefined {
  return parsed.magicUse.magicSubtypeOverride;
}

export function validateAbilityMagicQuota(state: GameState, playerId: string, parsed: CardTextAdapterResult): string | null {
  const type = parsed.magicUse.abilityConsumesMagicType;
  if (!type) return null;
  const player = state.players[playerId];
  if (!player) return 'Player does not exist';
  return player.usedMagicTypesThisTurn.has(type) ? `${type} Magic has already been used this turn` : null;
}

export function toCardTextEffectPlan(
  result: CardTextAdapterResult,
  actorId: string,
  bindings: Array<{ costInstanceIds?: string[]; targetInstanceIds?: string[] }> = [],
  state?: GameState,
  sourceInstanceId?: string
): EffectPlan | null {
  if (result.status !== 'PARSED_READY') return null;
  const operationClauses = result.clauses.filter(clause => clause.effects.length > 0 || clause.cost);
  const nonEffectClauses = result.clauses.filter(clause => clause.effects.length === 0 && !clause.cost);
  // Continuous clauses are applied live by the aura engine, not by the plan.
  if (nonEffectClauses.some(clause => !clause.equipRestriction && !clause.recognizedInherentRule &&
    clause.timing.mode !== 'CONTINUOUS' &&
    !clause.keywordSpecs.some(spec => spec.kind === 'COMBAT_KEYWORD'))) return null;
  const costs: EffectCost[] = [];
  const conditions: EffectCondition[] = [];
  const effects: EffectDefinition[] = [];
  const sequence: NonNullable<EffectPlan['sequence']> = [];
  for (const [index, clause] of operationClauses.entries()) {
    const plan = toEffectPlan(clause, actorId, bindings[index]?.costInstanceIds ?? [], state, bindings[index]?.targetInstanceIds ?? [], sourceInstanceId);
    if (!plan) return null;
    for (const cost of plan.costs ?? []) {
      costs.push(cost);
      sequence.push({ kind: 'cost', cost });
    }
    conditions.push(...(plan.conditions ?? []));
    for (const effect of plan.effects) {
      effects.push(effect);
      sequence.push({ kind: 'effect', effect });
    }
  }
  return effects.length ? { actorId, sourceCardType: result.attributes.type, ...(result.attributes.symbol ? { sourceCardSymbol: result.attributes.symbol } : {}), ...(sourceInstanceId ? { sourceInstanceId } : {}), costs, ...(conditions.length ? { conditions } : {}), effects, sequence } : null;
}

const TRIGGER_EVENT_TYPES: Record<string, TriggerAbility['eventType']> = {
  AVATAR_SUMMONED: 'AVATAR_SUMMONED', AVATAR_DESTROYED: 'AVATAR_DESTROYED',
  EXACT_COST: 'AVATAR_SUMMONED', BEFORE_MAIN_PHASE: 'PHASE_STARTED',
  ATTACK_DECLARED: 'ATTACK_DECLARED', BATTLE_STARTED: 'ATTACK_DECLARED',
  COMBAT_STARTED: 'ATTACK_DECLARED',
  BATTLE_ENDED: 'BATTLE_ENDED', TURN_ENDED: 'TURN_ENDED', PHASE_STARTED: 'PHASE_STARTED',
  LIFE_REVEALED: 'LIFE_REVEALED', MAGIC_PLAYED: 'MAGIC_PLAYED',
  DECK_MILLED: 'DECK_MILLED',
  ON_KILL_AVATAR: 'BATTLE_ENDED',
  AVATAR_DESTROYED_IN_BATTLE: 'BATTLE_ENDED',
  CONSTRUCT_DESTROYED: 'CONSTRUCT_LEFT',
  DUO_ENTERED: 'DUO_ENTERED',
  UNITE_APPLIED: 'UNITE_APPLIED'
};

/** True when the trigger or reaction engine dispatches the parsed event header. */
export function isRegisteredTriggerEvent(event: string): boolean {
  return Object.hasOwn(TRIGGER_EVENT_TYPES, event) ||
    event === 'AVATAR_WOULD_BE_DESTROYED' ||
    event === 'ABILITY_USED' ||
    event === 'AVATAR_TARGETED';
}

/** Maps a fully bound parsed trigger into Phase 2's typed TriggerAbility registration shape. */
export function toTriggerAbility(
  clause: ParsedCardTextClause,
  id: string,
  actorId: string,
  options: { costInstanceIds?: string[]; targetInstanceIds?: string[]; state?: GameState; sourceInstanceId?: string } = {}
): TriggerAbility | null {
  const rawEvent = clause.timing.event;
  const eventType = rawEvent ? TRIGGER_EVENT_TYPES[rawEvent] : undefined;
  if (!eventType || clause.timing.mode === 'CONTINUOUS' || clause.timing.mode === 'ACTIVATED') return null;
  const hasEventSubjectTarget = clause.effects.some(effect => effect.kind === 'destroy_avatar' && effect.target === 'event_subject');
  const targetInstanceIds = options.targetInstanceIds?.length ? options.targetInstanceIds : undefined;
  const plan = toEffectPlan(clause, actorId, options.costInstanceIds, options.state, targetInstanceIds, options.sourceInstanceId);
  if (!plan) return null;
  const hasRm01011ModScout = clause.effects.some(effect => effect.kind === 'rm01_011_mod_scout_mill');
  const hasCc03049Equip = clause.effects.some(effect => effect.kind === 'cc03_049_on_equip_destroy_magic');
  return {
    id, eventType, effects: plan.effects,
    ...(plan.costs?.length ? { costs: plan.costs } : {}),
    ...(plan.conditions?.length ? { conditions: plan.conditions } : {}),
    ...(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {}),
    ...(clause.timing.actorRelation ? { actorRelation: clause.timing.actorRelation } : {}),
    ...(clause.timing.eventSubject ? { eventSubject: clause.timing.eventSubject } : {}),
    ...(hasEventSubjectTarget ? { targetFromEvent: 'EVENT_SUBJECT' as const } : {}),
    ...(clause.timing.requiresExactGemPaid ? { requiresExactGemPaid: true } : {}),
    ...(clause.timing.requiresPaidCost ? { requiresPaidCost: true } : {}),
    ...((rawEvent === 'ON_KILL_AVATAR' || rawEvent === 'AVATAR_DESTROYED_IN_BATTLE') ? { requiresDestroyedDefender: true } : {}),
    ...(rawEvent === 'CONSTRUCT_DESTROYED' ? { requiresConstructDestroyed: true } : {}),
    ...(hasRm01011ModScout ? { requiresMagicSubtype: 'Modification' as const, requiresHeroWeaponMagic: true } : {}),
    ...(hasCc03049Equip ? { requiresMagicSubtype: 'Modification' as const, allowedZones: ['attached' as const, 'magicZone' as const] } : {}),
    ...(clause.timing.phase ? { phase: clause.timing.phase } : {}),
    ...(clause.timing.frequency === 'ONCE_PER_TURN' ? { frequency: 'ONCE_PER_TURN' } : {})
  };
}

export function parseCardText(card: Card): CardTextAdapterResult {
  const source = (card.mainEffect ?? '')
    .normalize('NFC')
    .trim()
    .replace(/""/g, '"')
    .replace(/\{red\s+"([\s\S]*?)"\s*\r?\n\}/g, '{red "$1"}')
    .replace(/\}\s*(?=คำสั่งเสีย\s*:)/g, '}\n');
  const lines = source.replace(/<br\s*\/?>/gi, '\n').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const ruleTexts: string[] = [];
  const abilityLines: string[] = [];
  for (const line of lines) {
    const marker = line.match(/#(?=\s|[A-Za-zก-๙])/);
    const hashIndex = marker?.index ?? -1;
    if (hashIndex >= 0) {
      if (line.slice(0, hashIndex).trim()) abilityLines.push(line.slice(0, hashIndex).trim());
      const ruleText = line.slice(hashIndex + 1).trim();
      if (ruleText) ruleTexts.push(ruleText);
    } else abilityLines.push(line);
  }
  const exactCostCondition = /(?:^|\n)\s*พอดี(?:\s|\()/u.test(source);
  const clauses = abilityLines.map(line => parseClause(line, source)).map(clause => clause.timing.event === 'AVATAR_SUMMONED' && exactCostCondition
    ? { ...clause, timing: { ...clause.timing, requiresExactGemPaid: true } } : clause);
  const continuousEffects = clauses.flatMap(clause => clause.timing.mode === 'CONTINUOUS' ||
    clause.source === 'Avatar เผ่าแมลง สัตว์ รัททาทุย และมนุษย์ POWER +1' ||
    clause.source === 'Avatar "นาค" ที่เป็น Symbol สัตว์มหัศจรรย์ POWER +1' ||
    clause.source === 'Avatar ที่มี Cost 2 หรือน้อยกว่า ทุกใบใน Avatar Zone ฝ่ายเราได้รับ สามัคคี' ||
    /^แต่ถ้าเป็น\s*["“][^"”]+["”]\s*POWER\s*\+\s*\d+\s*แทน$/.test(clause.source) ||
    (!clause.timing.mode && !clause.timing.event && !clause.timing.frequency && !clause.costText &&
      /เปลี่ยน\s*Symbol\s+ของ\s+Avatar\s+ทุกใบ/.test(clause.source))
      ? parseContinuousPowerEffects(clause.source) : []);
  const taggedMagic = [...source.matchAll(/ความสามารถนี้\s*ถือเป็นการใช้\s+(Normal|Modification|React|Land)\s+Magic/gi)].map(match => MAGIC_TYPES[match[1]]);
  // "โดยถือว่าเป็นการใช้ {react}" (ไต้ฝุ่น BT09-057) is the same React override
  // written with the keyword token instead of the full type name.
  const overrideMagic = [...source.matchAll(/โดยถือว่าเป็นการใช้\s+(?:(Normal|Modification|React|Land)\s+Magic|\{react\})/gi)]
    .map(match => MAGIC_TYPES[match[1] ?? 'React']);
  const magicUse = {
    ...(taggedMagic.length === 1 ? { abilityConsumesMagicType: taggedMagic[0] } : {}),
    ...(overrideMagic.length === 1 ? { magicSubtypeOverride: overrideMagic[0] } : {})
  };
  const reasons = clauses.flatMap(clause => clause.unresolved);
  if (clauses.some(clause => clause.attachedPowerModifier !== undefined || clause.attachedEndPhaseReady) &&
    (card.type !== 'Magic' || card.subtype !== 'Modification')) {
    reasons.push('attached POWER modifier requires a Modification Magic attachment context');
  }
  const nameRules = parseCardNameRules(card);
  const executableNameRuleCount = nameRules.secondaryNames.length + nameRules.additionalPrimaryNames.length;
  // "อย่าให้มีครั้งที่ 2" (BT05-058), "ตุตันคาเมน" (CC02-011), "เมฟิสโตเฟเลส" (KD02-001),
  // and "นายนิรยบาล แว่น" (KD02-007): their # Rule Texts are enforced directly by the engine.
  const recognizedRuleTexts = ruleTexts.filter(text =>
    /สามารถใช้การ์ด อย่าให้มีครั้งที่ 2 ได้ 1 ใบ ต่อเทิร์น เท่านั้น/.test(text) ||
    /ไม่สามารถใช้การ์ดใบนี้ได้ในเทิร์นแรกสุดของเกม/.test(text) ||
    /การ์ดใบนี้ใช้เป็น Cost การอัญเชิญได้เฉพาะ\s*Avatar\s*\{\s*Symbol\s+[^}]+\}\s*ที่มีสีของ Avatar เป็นสี\S+\s*เท่านั้น/.test(text) ||
    /เราสามารถควบคุม\s*[^#\n]+\s*ใน\s*Avatar Zone\s*ได้เพียง\s*1\s*ใบเท่านั้น/.test(text) ||
    /Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(text) ||
    /Avatar\s*ใบนี้ไม่สามารถ\s*อัญเชิญ\s*ได้\s*นอกจาก(?:จาก)?\s*ความสามารถ\s*ของ\s*Avatar\s*ใบนี้/.test(text) ||
    /สามารถควบคุม\s*["“]สมบัติศักดิ์สิทธิ์["”]\s*ได้สูงสุด\s*2\s*ใบใน\s*Magic Zone/.test(text) ||
    /การ์ดใบนี้ไม่สามารถลงสนามจากบนมือได้/.test(text) ||
    /(?:Avatar|การ์ด)\s*ใบนี้\s*นับ(?:ว่า)?เป็น\s*\{\s*[Ss]ymbol\s+[^}]+\}\s*ด้วย/.test(text) ||
    /สามารถมีการ์ดชื่อนี้ใน Construct Zone ได้สูงสุด 3 ใบ/.test(text) ||
    /สามารถใช้ความ(?:สามารถ)?ของ\s*Avatar\s*ชื่อ\s*พี่วัฒน์\s*BGN\s*ได้\s*เทิร์นละ\s*1\s*ครั้ง\s*เท่านั้น/.test(text) ||
    /Avatar\s*ใบนี้ไม่สามารถได้รับการเพิ่ม\s*POWER\s*จากการ์ดใบอื่น\s*ยกเว้น\s*หนึ่งเดียวเพื่อทุกอย่าง/.test(text) ||
    /^Avatar\s*ใบนี้ถือเป็น\s*Avatar\s*ทุกสี$/u.test(text) ||
    /^การ์ดใบนี้ใช้เป็น\s*Cost\s*การอัญเชิญได้เฉพาะ\s*Avatar\s*\{\s*[Ss]ymbol\s+[^}]+\}\s*เท่านั้น$/u.test(text) ||
    /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*"[^"]+"\s*การ์ดใบนี้จะถือว่ามี\s*GEM\s*\d+\s*(?:ไร้สี|สี[^\s]+)/.test(text) ||
    /สามารถใช้การ์ดใบนี้เป็น(?:ค่า)?\s*Cost\s*ในการอัญเชิญ\s*Avatar\s*["“]กุ่ย["”]\s*,?\s*["“]ฮอล["”]\s*หรือ\s*["“]นาย["”]\s*ได้โดยที่จะถือว่าเป็น\s*Gem\s*ไร้สี/iu.test(text)).length;
  if (ruleTexts.length - recognizedRuleTexts > executableNameRuleCount) reasons.push('inherent # Rule Text is retained as rule metadata but has no complete executable specification');
  if (taggedMagic.length > 1 || overrideMagic.length > 1) reasons.push('multiple or conflicting Magic type declarations');
  if (taggedMagic.length > 0 && overrideMagic.length > 0 && (taggedMagic.length !== 1 || overrideMagic.length !== 1)) reasons.push('cannot disambiguate mixed Magic-use declarations');
  const hasExecutableRule = clauses.some(clause => clause.effects.length > 0 || clause.equipRestriction !== undefined ||
    clause.attachedPowerModifier !== undefined || clause.attachedEndPhaseReady || clause.recognizedInherentRule ||
    clause.keywordSpecs.some(spec => spec.kind === 'COMBAT_KEYWORD')) || continuousEffects.length > 0 || recognizedRuleTexts > 0;
  if (!hasExecutableRule) reasons.push('card has no executable effect, combat keyword, equip restriction, or continuous rule');
  const isFlavorVanilla = FLAVOR_VANILLA_TEXTS.has(source);
  if (!isFlavorVanilla && AMBIGUOUS_WORDING.test(source)) reasons.push('wording explicitly matches an unresolved or ambiguous-rule marker');
  const status: CardTextStatus = (!isFlavorVanilla && AMBIGUOUS_WORDING.test(source)) || reasons.some(reason => /conflicting|cannot disambiguate|ambiguous-rule/.test(reason))
    ? 'AMBIGUOUS' : reasons.length ? 'UNSUPPORTED' : 'PARSED_READY';
  const resolvedClauses = status === 'PARSED_READY' ? clauses : clauses.map(clause => ({ ...clause, effects: [] }));
  return {
    status, ...(reasons.length ? { reason: [...new Set(reasons)].join('; ') } : {}),
    attributes: {
      printId: card.printId, name: card.name, type: card.type, subtype: card.subtype ?? null,
      soi: card.soi, cost: card.cost, gem: card.gem, gemColor: card.gemColor ?? null,
      power: card.power, symbol: card.symbol ?? null, color: card.color, rarity: card.rarity,
      dropRate: card.dropRate, favorText: card.favorText, creator: card.creator,
      isOnlyOne: card.isOnlyOne, isBias: card.isBias, isCollab: card.isCollab,
      ...(ruleTexts.length ? { ruleTextProtected: true } : {})
    }, ruleTexts, nameRules, clauses: resolvedClauses, continuousEffects, magicUse
  };
}

export function parseCardTextDatabase(cards: Card[]): Record<CardTextStatus, number> {
  const totals: Record<CardTextStatus, number> = { PARSED_READY: 0, UNSUPPORTED: 0, AMBIGUOUS: 0 };
  for (const card of cards) totals[parseCardText(card).status] += 1;
  return totals;
}

/** Printed destruction-protection conditions ("สว นาโนแมชชีน" BT06-037). */
export function parseProtectionShields(card: Card): Array<{ attackerPowerLessThan?: number; sourceCardType?: 'Magic' }> {
  const source = (card.mainEffect ?? '').normalize('NFC');
  const shields: Array<{ attackerPowerLessThan?: number; sourceCardType?: 'Magic' }> = [];
  const battle = source.match(/ไม่ถูกทำลายจากการต่อสู้จาก Avatar ที่ POWER น้อยกว่า (\d+)/);
  if (battle) shields.push({ attackerPowerLessThan: Number(battle[1]) });
  if (/ไม่ถูกทำลายจากความสามารถของ Magic Card/.test(source)) shields.push({ sourceCardType: 'Magic' });
  return shields;
}

/** Printed "ไม่สามารถถูกเปลี่ยนการควบคุมได้" / "จะไม่ถูกเปลี่ยนการควบคุม" (PRMO-129) continuous immunity. */
export function hasControlChangeImmunityText(card: Card): boolean {
  return /ไม่สามารถถูกเปลี่ยนการควบคุมได้|จะไม่ถูกเปลี่ยนการควบคุม/.test(card.mainEffect ?? '');
}

/** Printed "#Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้" Rule Text (CC02-011). */
export function cannotBeSummonedFromHell(card: Card): boolean {
  return /Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.mainEffect ?? '');
}

/** True for BT08-010 / BT11-003: inherits abilities of equipped "ไอ้นัท" cards. */
export function hasNatInheritAttachedRule(card: Card): boolean {
  return /ถ้า Avatar ใบนี้\s*สวมใส่ "ไอ้นัท" อยู่ จะได้รับ ความสามารถของการ์ด "ไอ้นัท"/.test(card.mainEffect ?? '');
}

/** Synthetic activated clause granted to an equipped "ไอ้นัท" by BT11-064 ดาบแห่งแสงอรุณ & นัทคาลิเบอร์. */
export function buildBt11064NatActivatedClause(): ParsedCardTextClause {
  const source = 'สั่งใช้ เซ่นไหว้ Avatar ใบนี้ และทิ้ง การ์ดบนมือ 1 ใบ : อัญเชิญ จุติ "เซอร์นัท" 1 ใบ จาก Deck ลง Avatar Zone เรา จากนั้นสับ Deck';
  return {
    source,
    effectText: source,
    costEffectSeparator: ':',
    keywords: ['สั่งใช้', 'จุติ'],
    keywordSpecs: [{ keyword: 'สั่งใช้', kind: 'ACTIVATED' }, { keyword: 'จุติ', kind: 'TRIGGER' }],
    timing: { mode: 'ACTIVATED' },
    conditions: [],
    quotedReferences: [createNameReference('เซอร์นัท', true)],
    exactNameReferences: [],
    effects: [{ kind: 'bt11_064_evolve_sir_nat' }],
    unresolved: []
  };
}

/** "ภาคีสะพานเหล็ก" (BT12-005): Symbol → combat keyword granted to the Avatar paid for. */
export function getSummonCostKeywordGrants(card: Card): Array<{ symbol: string; keyword: string }> | null {
  const source = (card.mainEffect ?? '').normalize('NFC');
  if (!/ถูกใช้เป็นค่า Cost เพื่ออัญเชิญ Avatar/.test(source)) return null;
  const mappings = [...source.matchAll(/เป็น\s*\{\s*[Ss]ymbol\s+([^}]+)\}\s*ได้รับ\s*(สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง)/g)]
    .map(match => ({ symbol: match[1].trim(), keyword: match[2] }));
  return mappings.length ? mappings : null;
}
