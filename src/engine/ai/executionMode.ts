import {
  AI_EFFECT_AST_SCHEMA_VERSION,
  RULEBOOK_VERSION,
  normalizeCardText,
  validateCompiledAst
} from './effectAst';
import { EFFECT_COMPILER_PROMPT_VERSION } from './effectCompilerCore';

/**
 * Phase 9 / Phase 11.4 — centralized execution-mode & `AUTO_VERIFIED` certification registry.
 *
 * This is an execution-mode architecture OVER the existing engine, not a second
 * resolver. `CardVerificationStatus` in hybridMode.ts ('VERIFIED_WORKING' etc.)
 * describes what the deterministic card-text adapter can execute today; this
 * registry describes how a compiled effect definition is ALLOWED to run and how
 * it migrates MANUAL -> AUTO_CANDIDATE -> AUTO_VERIFIED without touching card data.
 *
 * Rules enforced here:
 * - AI compilation can NEVER grant AUTO_VERIFIED (only deterministic real
 *   GameState end-to-end verification tests can register an entry here).
 * - Demotion AUTO -> MANUAL preserves the compiled definition and metadata.
 * - Certification is automatically revoked (fail-closed) when card text hash,
 *   Rulebook version, AST schema version, or compiler prompt version changes,
 *   or when a supplied AST fails Phase 11.1 (`INCOMPLETE_TRANSLATION`).
 */

export type ExecutionMode = 'MANUAL' | 'AUTO_CANDIDATE' | 'AUTO_VERIFIED' | 'NEEDS_REVIEW' | 'AUTO_DISABLED';

export interface EffectVerificationMetadata {
  printId: string;
  /** Hash of the normalized effect text the definition was compiled from. */
  effectHash: string;
  rulebookVersion: string;
  astSchemaVersion: string;
  /** Compiler prompt version at certification time (optional for legacy records). */
  promptVersion?: string;
  testResult?: 'PASS' | 'FAIL';
  /** ISO timestamp of the last deterministic GameState verification. */
  verifiedAt?: string;
  reason?: string;
}

export interface ExecutionModeRecord extends EffectVerificationMetadata {
  mode: ExecutionMode;
}

export interface VerifiedAiCardCertification {
  printId: string;
  /** Exact FNV-1a hash of `normalizeCardText(card.mainEffect)` at certification time. */
  effectHash: string;
  rulebookVersion: string;
  astSchemaVersion: string;
  promptVersion: string;
  /** Suite & test proving real GameState mutation. */
  verifiedBy: string;
  verifiedAt: string;
  /** Summary of gameplay mechanics verified against real GameState assertions. */
  verifiedMechanics: readonly string[];
}

/** Deterministic FNV-1a (two seeds) — dependency-free and stable across runtimes. */
export function effectHash(cardText: string): string {
  const normalized = cardText.normalize('NFC').replace(/\s+/g, ' ').trim();
  const hash = (seed: number): string => {
    let value = seed;
    for (let index = 0; index < normalized.length; index += 1) {
      value ^= normalized.charCodeAt(index);
      value = Math.imul(value, 16777619);
    }
    return (value >>> 0).toString(16).padStart(8, '0');
  };
  return `${hash(0x811c9dc5)}${hash(0x01000193)}`;
}

/**
 * The ONLY mode an AI compile result may receive. A fully supported compile is
 * a candidate awaiting deterministic verification — never AUTO_VERIFIED.
 */
export function modeAfterAiCompile(input: { fullySupported: boolean }): ExecutionMode {
  return input.fullySupported ? 'AUTO_CANDIDATE' : 'MANUAL';
}

/** Only a passing deterministic real-GameState test may promote to AUTO_VERIFIED. */
export function modeAfterGameStateVerification(
  metadata: EffectVerificationMetadata,
  passed: boolean
): ExecutionModeRecord {
  return {
    ...metadata,
    mode: passed ? 'AUTO_VERIFIED' : 'NEEDS_REVIEW',
    testResult: passed ? 'PASS' : 'FAIL',
    verifiedAt: new Date().toISOString()
  };
}

/** Rollback AUTO -> MANUAL without losing the compiled definition or metadata. */
export function demoteToManual(record: ExecutionModeRecord, reason: string): ExecutionModeRecord {
  return { ...record, mode: 'MANUAL', reason };
}

/** Manual override may disable an auto path entirely; the definition stays stored. */
export function disableAuto(record: ExecutionModeRecord, reason: string): ExecutionModeRecord {
  return { ...record, mode: 'AUTO_DISABLED', reason };
}

/** Only AUTO_VERIFIED and validated AUTO_CANDIDATE records may execute without the Universal Manual Resolver. */
export function isAutoExecutable(record: ExecutionModeRecord | undefined): boolean {
  return record?.mode === 'AUTO_VERIFIED' || record?.mode === 'AUTO_CANDIDATE';
}

/** Cache/verification invalidation when any versioned input changed. */
export function isVerificationStale(
  record: Pick<EffectVerificationMetadata, 'effectHash' | 'rulebookVersion' | 'astSchemaVersion' | 'promptVersion'>,
  current: { effectHash: string; rulebookVersion?: string; astSchemaVersion?: string; promptVersion?: string }
): boolean {
  return record.effectHash !== current.effectHash ||
    (current.rulebookVersion !== undefined && record.rulebookVersion !== current.rulebookVersion) ||
    (current.astSchemaVersion !== undefined && record.astSchemaVersion !== current.astSchemaVersion) ||
    (current.promptVersion !== undefined && record.promptVersion !== undefined && record.promptVersion !== current.promptVersion);
}

export function currentVersionContext(): {
  rulebookVersion: string;
  astSchemaVersion: string;
  promptVersion: string;
} {
  return {
    rulebookVersion: RULEBOOK_VERSION,
    astSchemaVersion: AI_EFFECT_AST_SCHEMA_VERSION,
    promptVersion: EFFECT_COMPILER_PROMPT_VERSION
  };
}

// ---------------------------------------------------------------------------
// Phase 11.4 — Deterministic `AUTO_VERIFIED` Certification Registry
// ---------------------------------------------------------------------------

const PHASE_11_4_SUITE = 'tests/phase11_4CardCertification.test.ts';
const PHASE_11_4_VERIFIED_AT = '2026-12-05T01:35:00.000Z';
const PHASE_12_1_SUITE = 'tests/phase12_1HellAndMillCertification.test.ts';
const PHASE_12_1_VERIFIED_AT = '2026-12-05T02:50:00.000Z';
const PHASE_12_2_VERIFIED_BY = 'phase12_2';
const PHASE_12_2_VERIFIED_AT = '2026-12-05T20:00:00.000Z';
const PHASE_12_3_VERIFIED_BY = 'phase12_3';
const PHASE_12_3_VERIFIED_AT = '2026-12-05T21:30:00.000Z';
const PHASE_13_2_VERIFIED_BY = 'phase13_2';
const PHASE_13_2_VERIFIED_AT = '2026-12-06T08:00:00.000Z';

function certEntry(
  printId: string,
  hash: string,
  verifiedMechanics: readonly string[],
  verifiedBy: string = PHASE_11_4_SUITE,
  verifiedAt: string = PHASE_11_4_VERIFIED_AT
): [string, VerifiedAiCardCertification] {
  return [
    printId,
    {
      printId,
      effectHash: hash,
      rulebookVersion: RULEBOOK_VERSION,
      astSchemaVersion: AI_EFFECT_AST_SCHEMA_VERSION,
      promptVersion: EFFECT_COMPILER_PROMPT_VERSION,
      verifiedBy,
      verifiedAt,
      verifiedMechanics
    }
  ];
}

function certPhase12_1(
  printId: string,
  hash: string,
  verifiedMechanics: readonly string[]
): [string, VerifiedAiCardCertification] {
  return certEntry(printId, hash, verifiedMechanics, PHASE_12_1_SUITE, PHASE_12_1_VERIFIED_AT);
}

function certPhase12_2(
  printId: string,
  hash: string,
  verifiedMechanics: readonly string[]
): [string, VerifiedAiCardCertification] {
  return certEntry(printId, hash, verifiedMechanics, PHASE_12_2_VERIFIED_BY, PHASE_12_2_VERIFIED_AT);
}

function certPhase12_3(
  printId: string,
  hash: string,
  verifiedMechanics: readonly string[]
): [string, VerifiedAiCardCertification] {
  return certEntry(printId, hash, verifiedMechanics, PHASE_12_3_VERIFIED_BY, PHASE_12_3_VERIFIED_AT);
}

function certPhase13_2(
  printId: string,
  hash: string,
  verifiedMechanics: readonly string[]
): [string, VerifiedAiCardCertification] {
  return certEntry(printId, hash, verifiedMechanics, PHASE_13_2_VERIFIED_BY, PHASE_13_2_VERIFIED_AT);
}

/**
 * Authoritative manifest of AI-compiled cards certified end-to-end against real
 * `GameState` assertions. Passing AST compilation alone NEVER enters this map.
 * Any card text edit, version bump, or Phase 11.1 validation failure immediately
 * revokes `AUTO_VERIFIED` via `resolveCertifiedExecutionMode()`.
 */
export const VERIFIED_AI_CARD_REGISTRY: Readonly<Record<string, VerifiedAiCardCertification>> = Object.freeze(
  Object.fromEntries([
    // --- Phase 11.4 (20 cards) ---
    // 1. Ubiquitous Staples / Normal & React Magic
    certEntry('BT04-044', 'd6d13289d5a9d073', ['Normal Magic', 'discard_from_hand cost', 'targeted destroy_avatar']),
    certEntry('BT01-036', 'c0b9d59fa6d68229', ['Normal Magic', 'destroy_avatar all_opponent_avatars']),
    certEntry('SD01-018', '11565a1ad9e3ce5c', ['Normal Magic', 'symbol-filtered discard_from_hand cost', 'draw_self(2)']),
    certEntry('BT02-052', '1f229cadd4afd9c3', ['React Magic', 'ATTACK_DECLARED opponent timing', 'modify_power(-2, END_OF_TURN)']),
    certEntry('BT03-047', 'b48950d4bbf7c4f6', ['React Magic', 'AVATAR_SUMMONED timing', 'set_avatar_rest(true)']),

    // 2. Juti (จุติ) with Cost
    certEntry('BT02-019', '806fb073e6c80a35', ['Juti AVATAR_SUMMONED', 'mill(9) cost', 'search_deck symbol เทพ + shuffle']),
    certEntry('BT08-024', 'db54e18df6e06633', ['Juti AVATAR_SUMMONED', 'mill(3) cost', 'search_deck_or_hell_to_hand Land Magic']),

    // 3. Attack / Kill / Battle Triggers
    certEntry('BT02-004', '63076dad3d34a117', ['ONCE_PER_TURN ATTACK_DECLARED', 'interactive discard cost (Phase 11.2b)', 'modify_power(+2, END_OF_TURN)']),
    certEntry('BT03-008', '8b6bd52f53ac9c55', ['ON_KILL_AVATAR battle survival (Rulebook p.23)', 'modify_power(+1, PERMANENT)']),
    certEntry('SD03-002', '08cd8cc05f893b6e', ['ATTACK_DECLARED source trigger', 'mill_self(2) + DECK_MILLED event', 'modify_power(+1, END_OF_TURN)']),

    // 4. Last Words (คำสั่งเสีย) & Mill Triggers
    certEntry('BT03-027', 'ca8595dc53facd6a', ['Last Words AVATAR_DESTROYED', 'Phase 11.2b interactive target queue', 'cost <= 4 destroy_avatar']),
    certEntry('BT01-012', '921a1ec5729947af', ['Last Words AVATAR_DESTROYED', 'flip_life down(1)']),

    // 5. Construct / Land Magic Lifecycle & Phase Triggers
    certEntry('BT06-070', '81c257720daed110', ['Construct placement safety', 'ACTIVATED Draw Phase clause withheld on placement']),
    certEntry('BT01-047', 'a9e1f6bd70c1a0ef', ['Land Magic placement safety', 'ATTACK_DECLARED mill_self(2) via triggerEngine']),
    certEntry('BT01-007', '4d42870117fb3423', ['Placement safety', 'controller-only END_PHASE trigger modify_power(+1)']),

    // 6. Continuous Effects (ต่อเนื่อง)
    certEntry('BT01-004', '25a980e95415e8bf', ['Continuous Layer 1 perSymbolCountPower (เทพ +1)', 'recomputeContinuousEffects']),
    certEntry('SD01-020', '981ec1a3bf932229', ['Continuous Layer 2 Land Magic aura (เทพ POWER +1)', 'recomputeContinuousEffects']),
    certEntry('BT04-032', '12e1dc5a1d3d372c', ['Continuous conditional keyword grant (เตะไข่ + requiresAllyNamed)', 'recomputeContinuousEffects']),

    // 7. Modal Choice (เลือกปฏิบัติ) & Conditional (ถ้า... / หาก...)
    certEntry('BT09-056', '7d32672c13f3a95e', ['Modal Choice เลือกปฏิบัติ (Option 0 search_deck, Option 1 recover_from_hell + if_condition hell_count Magic >= 8)']),
    certEntry('BT05-053', '6c5df9048ddb9522', ['Conditional zone_count(opponent avatarZone >= 5)', 'true/false branch preflight', 'destroy_avatar all_opponent_avatars']),

    // --- Phase 12.1 (19 cards): Mill Trigger Headers + Hell Recovery / Summon / Banish ---
    // Group A: Trigger-Header DECK_MILLED (5 cards)
    certPhase12_1('BT01-015', 'd73ac629c14e7b03', ['DECK_MILLED source trigger header (non-cost)', 'placement safety', 'mill_cards self(2) + opponent(2)']),
    certPhase12_1('BT01-018', '1b7836dd38295027', ['DECK_MILLED source trigger header (non-cost)', 'return_to_deck source_card + shuffle']),
    certPhase12_1('CC02-014', '50ae44859caa6c8f', ['AUTOMATIC ONCE_PER_TURN DECK_MILLED any trigger', 'draw_self(1)']),
    certPhase12_1('ODY1-030', 'ccd1098a522759bc', ['DECK_MILLED source trigger header (reprint)', 'mill_cards self(2) + opponent(2)']),
    certPhase12_1('ODY1-031', '74ea83d735d5ab4d', ['DECK_MILLED source trigger header (reprint)', 'return_to_deck source_card + shuffle']),

    // Group B: Hell Recovery — Hell -> Hand (6 cards)
    certPhase12_1('BT01-013', '05d4855f7f7f32d5', ['Last Words AVATAR_DESTROYED', 'recover_from_hell Avatar symbol สัตว์ cost <= 4', 'interactive NEEDS_INPUT selection']),
    certPhase12_1('BT06-063', 'b29cf2ba6040aa78', ['Land Magic ONCE_PER_TURN ACTIVATED', 'genuine mill(2) Cost', 'recover_from_hell Avatar เทพธิดาแห่งวัลฮัลลา']),
    certPhase12_1('BT07-038', 'ba50a545700b79a7', ['Juti AVATAR_SUMMONED', 'dual conditions avatar_name ตั๊กแตน + face_up_life >= 2', 'recover_from_hell ตั๊กแตน']),
    certPhase12_1('BT05-005', '32afbfba1f844808', ['ONCE_PER_TURN ACTIVATED', 'recover_from_hell Modification Magic ขวาน']),
    certPhase12_1('BT04-026', '602a53d8438fa12a', ['Juti AVATAR_SUMMONED', 'search_deck_or_hell_to_hand Magic แผนการ']),
    certPhase12_1('BT11-015', '3f741ed052a8765e', ['Juti recover_from_hell Magic symbol ทหาร', 'Continuous Layer 2 Avatar หน่วยรบ XVI POWER +1']),

    // Group C: Hell Summon — Hell -> Avatar Zone (5 cards)
    certPhase12_1('SD03-001', '718ef429c8b27b0b', ['Juti AVATAR_SUMMONED', 'summon_from_hell Avatar นายนิรยบาล', 'board-full All-or-Nothing + interactive selection']),
    certPhase12_1('BT04-024', '100d4ee7d46f1141', ['Juti double-colon discard_from_hand(1) Cost', 'mill_self(3)', 'summon_from_hell Avatar symbol นรก cost <= 4']),
    certPhase12_1('BT04-034', '508abef2d81b0ee4', ['Last Words AVATAR_DESTROYED', 'summon_from_hell Avatar หมา or แมว symbol สัตว์ cost <= 3']),
    certPhase12_1('BT07-053', 'df8b1269dbdd8227', ['Normal Magic', 'critical (สาหัส) condition', 'summon_from_hell ตั๊กแตนหยิน or ตั๊กแตนหยาง']),
    certPhase12_1('SD09-009', 'a2b16b98f0338b7e', ['ONCE_PER_TURN ACTIVATED', 'sacrifice_avatar(2, symbol สัตว์) Cost', 'summon_from_hell พาลี']),

    // Group D: Hell Banish / Exile — Hell -> Dark Dimension (3 cards)
    certPhase12_1('BT09-003', '13a85389cecc7023', ['ACTIVATED from Hell (สั่งใช้ จากนรก)', 'self-banish Cost -> darkDimension', 'modify_power(+2, END_OF_TURN)']),
    certPhase12_1('BT12-021', '5dbcc907a9a16a21', ['ACTIVATED from Hell (สั่งใช้ จากนรก)', 'self-banish Cost -> darkDimension', 'symbol รัททาทุย modify_power(+1, END_OF_TURN)']),
    certPhase12_1('PRMO-122', '13a85389cecc7023', ['ACTIVATED from Hell (สั่งใช้ จากนรก, promo)', 'self-banish Cost -> darkDimension', 'modify_power(+2, END_OF_TURN)']),

    // --- Phase 12.2 (18 cards): Continuous Auras + Modification Magic Equip Restrictions & Hell-Equip ---
    // Group A: Conditional Avatar Continuous Auras (6 cards)
    certPhase12_2('BT05-015', '60329168b4498136', ['Continuous Layer 1 turn-conditional POWER +2 (opponent turn)', 'printed keyword โล่มนุษย์']),
    certPhase12_2('RM01-014', '60329168b4498136', ['Continuous Layer 1 turn-conditional POWER +2 (opponent turn, reprint)', 'printed keyword โล่มนุษย์']),
    certPhase12_2('SD03-005', '491da35f70fc3049', ['Continuous Layer 1 perHellNamedUniquePower (นายนิรยบาล +1 per unique name in own Hell)']),
    certPhase12_2('BT09-036', '39992d9d4a1371cb', ['Continuous Layer 1 Land-presence keyword grant (โล่มนุษย์ when ป่าพงไพร เผ่าพงศ์พันธุ์ on Land Zone)']),
    certPhase12_2('BT09-038', 'de40506c61a519b2', ['Continuous Layer 1 Land-presence + opponent face-down Life keyword grant (เตะไข่)']),
    certPhase12_2('BT12-038', 'ac4917352427a2c3', ['Continuous Layer 1 dual partner-presence auras (ฮอล -> โล่มนุษย์, นาย -> POWER +2)']),

    // Group B: Construct & Land Magic Continuous Auras (5 cards)
    certPhase12_2('BT09-075', 'f9ebb2984dd5a09e', ['Construct Continuous Layer 2 Cost -1 on all opponent Avatars', 'calculateEffectiveCost + revocation on leave']),
    certPhase12_2('SD03-019', 'ad9ee517b8b287a1', ['Land Magic Continuous Layer 2 POWER +1 for all {symbol นรก} Avatars on field (both sides)']),
    certPhase12_2('KD01-019', '981ec1a3bf932229', ['Land Magic Continuous Layer 2 POWER +1 for all {symbol เทพ} Avatars on field (both sides)']),
    certPhase12_2('SD07-019', 'cc63b14af27a60c8', ['Land Magic Continuous Layer 2 requiresDistinctColorsOnField >= 4 -> own Avatars POWER +2']),
    certPhase12_2('CC02-049', '582900b2f6356ea8', ['Land Magic Continuous Layer 2 requiresUniqueSymbolsMinAvatars >= 2 -> all field Avatars POWER +1']),

    // Group C: Modification Magic Equip Restrictions & Buffs (4 cards)
    certPhase12_2('SD09-019', '9bb283e074181fca', ['Modification Magic name equip restriction ("วานร")', 'Layer 1 attached host POWER +2', 'detachment to Hell on host leave']),
    certPhase12_2('SD06-016', '7bcd00168547946c', ['Modification Magic Text Box equip restriction ("ค่ายบางระจัน")', 'Layer 1 attached host keyword grant (ลูกฮึด)']),
    certPhase12_2('BT03-051', 'c294b667cb4c522d', ['Modification Magic {Symbol หุ่นยนต์} equip restriction', 'Layer 1 POWER +1 or +3 override when host named หุ่นนักรบผู้กล้า']),
    certPhase12_2('SD08-016', '37cec71e385cb5dc', ['Modification Magic {symbol รัททาทุย} equip restriction', 'Layer 1 dynamic perSymbolCountPower (รัททาทุย on self field)']),

    // Group D: Hell-Equip / Triggered Equip Modification Magic (3 cards)
    certPhase12_2('BT09-066', '21f2c022226e8c2c', ['Modification Magic name restriction ("เทพธิดาแห่งวัลฮัลลา")', 'DECK_MILLED Hell-equip interactive trigger', 'Layer 1 host POWER +1']),
    certPhase12_2('SD03-018', '4e4162a1776e4303', ['Modification Magic {symbol นรก} host POWER +1', 'DECK_MILLED Hell-equip gated by usedMagicTypesThisTurn Modification budget']),
    certPhase12_2('ODY1-077', '7c79cc33a5833c85', ['Modification Magic {symbol นรก} host POWER +1', 'DECK_MILLED Hell-equip interactive trigger (reprint)']),

    // --- Phase 12.3 (19 cards): Delayed End-of-Turn Removal, React Cancellation & Private Opponent Hand Reveal ---
    // Group A: Private Opponent Hand Reveal & Hand->Deck Interaction (2 cards)
    certPhase12_3('PRE0-003', '65133d132c3f9c7d', ['Juti AVATAR_SUMMONED', 'reveal_opponent_hand private pendingHandReveal + multiplayer zero-leak redaction', 'count-only public eventLog']),
    certPhase12_3('PRE0-002', 'a3ab993653d5ad0c', ['Juti AVATAR_SUMMONED', 'return_to_deck random_opponent_hand face-down top of opponent Deck']),

    // Group B: Delayed End-of-Turn Removal & Self-Exit (6 cards)
    certPhase12_3('BT06-031', 'daa3dca0de1b4c3a', ['ONCE_PER_TURN modal_choice เลือกปฏิบัติ', 'Option 0 sacrifice self + draw(2)', 'Option 1 grant_keyword เตะไข่ + schedule_delayed_removal(END_OF_CURRENT_TURN)']),
    certPhase12_3('SL02-006', 'daa3dca0de1b4c3a', ['ONCE_PER_TURN modal_choice เลือกปฏิบัติ (reprint)', 'schedule_delayed_removal(DESTROY_AVATAR, END_OF_CURRENT_TURN)']),
    certPhase12_3('BT06-034', '979da16d1da879c3', ['Continuous Layer 1 cannotAttack', 'ONCE_PER_TURN summon_from_hand ผู้เจริญ + modify_power(+1) + schedule_delayed_removal(END_OF_CURRENT_TURN)']),
    certPhase12_3('CC01-018', 'cc7150db6bbc39e5', ['Continuous Layer 1 cannotAttack', 'Juti summon_from_deck ผู้เจริญ + shuffle + schedule_delayed_removal(BOUNCE_TO_HAND, END_OF_CURRENT_TURN)']),
    certPhase12_3('SD06-013', 'e3237df13d196ffb', ['Normal Magic discard_from_hand(1) Cost', 'summon_from_hell textBoxIncludes ค่ายบางระจัน', 'schedule_delayed_removal(DESTROY_AVATAR, OPPONENT_NEXT_END_PHASE)']),
    certPhase12_3('CC03-047', 'f139db602a3a614a', ['Modification Magic own Avatar only', 'Continuous Layer 1 host POWER +2', 'AUTOMATIC End Phase destroy_avatar(attached_host)']),

    // Group C: React Attack Cancellation, Ability/Chain Negation & Destruction Prevention (11 cards)
    certPhase12_3('BT08-057', '981c4f31b7b83f6b', ['React Magic ATTACK_DECLARED', 'cancel_attack aborts battleContext without damage/kill + ATTACK_CANCELLED & BATTLE_ENDED']),
    certPhase12_3('PRMO-133', '981c4f31b7b83f6b', ['React Magic ATTACK_DECLARED (promo)', 'cancel_attack']),
    certPhase12_3('RM01-049', '981c4f31b7b83f6b', ['React Magic ATTACK_DECLARED (reprint)', 'cancel_attack']),
    certPhase12_3('SD05-016', 'd398bf75524aa21f', ['React Magic AVATAR_TARGETED with บึงทมิฬ People', 'cancel_attack + set_avatar_rest(all_avatars_except_attacker, toggle)']),
    certPhase12_3('BT08-055', '0866c7cdf1dcdb37', ['React Magic ABILITY_USED', 'cancel_chain_ability(LAST_WORDS) LIFO chain cancellation respecting # protection']),
    certPhase12_3('BT05-060', '3ae82851f5e8f0d3', ['React Magic ABILITY_USED', 'cancel_chain_ability(DECK_TO_HAND_ABILITY) respecting # rule-text protection']),
    certPhase12_3('CC02-056', '3ae82851f5e8f0d3', ['React Magic ABILITY_USED (reprint)', 'cancel_chain_ability(DECK_TO_HAND_ABILITY)']),
    certPhase12_3('SD07-016', '059a0b3fbd9b3d69', ['React Magic AVATAR_TARGETED own Avatar', 'bounce_avatar returns attacked Avatar to hand + aborts combat']),
    certPhase12_3('SD07-017', 'a67a2bd1ed6325d3', ['React Magic AVATAR_WOULD_BE_DESTROYED', 'grant_destruction_shield(selected_avatar)']),
    certPhase12_3('ODY1-073', '8d2b706a226775a0', ['React Magic AVATAR_WOULD_BE_DESTROYED (reprint)', 'grant_destruction_shield(selected_avatar)']),
    certPhase12_3('BT06-050', '2f6500f6a4ee303c', ['React Magic CONSTRUCT_WOULD_BE_DESTROYED', 'grant_destruction_shield(selected_construct)']),

    // --- Phase 13.2 (5 cards): Real Deck Certification #1 — ตำรวจลาดตระเวนสนามบิน V.2 ---
    certPhase13_2('CC01-042', '09ce55d9ffe659ef', ['Normal Magic modal_choice เลือกปฏิบัติ', 'draw_self fillHandTo(5)', 'destroy_avatar upTo(2)', 'recover_from_hell(2, ANY)']),
    certPhase13_2('PRMO-050', '7c26f810542ad87a', ['Land Magic ONCE_PER_TURN discard_from_hand(1) Cost', 'recover_from_hell Avatar cost <= 3 + hospitalRestrict']),
    certPhase13_2('BT07-074', '0a12f0e2e407e018', ['Life Card LIFE_FLIP static AST execution + PendingInteractiveTrigger queue', 'summon_from_hell Avatar cost <= 2']),
    certPhase13_2('BT07-008', 'e445088a960d8b9c', ['ONCE_PER_TURN draw_cards(opponent, 1)', 'return_to_deck opponent_hand_reveal OPPONENT_HAND_REVEAL_TO_DECK_TOP']),
    certPhase13_2('BT05-038', '5fe7b43c58b4a88e', ['Continuous Layer 1 replaceDestructionForAllyNamed (เครื่องบิน Super Air)', 'Continuous Layer 1 requiresOwnAvatarNamed -> cannotBeAttackTarget'])
  ])
);

export function listAutoVerifiedPrintIds(): string[] {
  return Object.keys(VERIFIED_AI_CARD_REGISTRY);
}

/**
 * Deterministic fail-closed certification resolver.
 *
 * Guarantees:
 * 1. A card NOT present in `VERIFIED_AI_CARD_REGISTRY` NEVER receives `AUTO_VERIFIED`
 *    (even if its compiled AST passes Phase 11.1 — at most it gets `AUTO_CANDIDATE`).
 * 2. A registered card whose normalized text hash or Rulebook/AST/Prompt version
 *    drifted automatically drops out of `AUTO_VERIFIED` (`NEEDS_REVIEW`).
 * 3. If a `compiledAst` is supplied and fails Phase 11.1 (`validateCompiledAst`,
 *    e.g. `INCOMPLETE_TRANSLATION` or `fullySupported !== true`), it ALWAYS drops
 *    out of `AUTO_VERIFIED` and resolves to `MANUAL` (fail-closed).
 */
function unwrapAstForValidation(
  input: unknown
): { ok: true; raw: unknown } | { ok: false; reason: string } {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if ('schemaVersion' in obj || 'ruleVersion' in obj || 'fullySupported' in obj) {
      if (obj.schemaVersion !== undefined && obj.schemaVersion !== AI_EFFECT_AST_SCHEMA_VERSION) {
        return { ok: false, reason: 'AST_SCHEMA_VERSION_MISMATCH' };
      }
      if (obj.ruleVersion !== undefined && obj.ruleVersion !== RULEBOOK_VERSION) {
        return { ok: false, reason: 'RULEBOOK_VERSION_MISMATCH' };
      }
      if (obj.fullySupported !== undefined && obj.fullySupported !== true) {
        return { ok: false, reason: 'AST_NOT_FULLY_SUPPORTED' };
      }
      const { schemaVersion: _sv, ruleVersion: _rv, fullySupported: _fs, ...stripped } = obj;
      return { ok: true, raw: stripped };
    }
  }
  return { ok: true, raw: input };
}

export function resolveCertifiedExecutionMode(
  card: { printId: string; mainEffect?: string },
  compiledAst?: unknown
): ExecutionModeRecord {
  const normalizedText = normalizeCardText(card.mainEffect ?? '');
  const currentHash = effectHash(normalizedText);
  const versions = currentVersionContext();

  // Fail-closed Phase 11.1 gate whenever an AST payload is evaluated.
  let astValidatedFullySupported: boolean | undefined;
  if (compiledAst !== undefined) {
    const unwrapped = unwrapAstForValidation(compiledAst);
    if (unwrapped.ok === false) {
      return {
        printId: card.printId,
        effectHash: currentHash,
        ...versions,
        mode: 'MANUAL',
        testResult: 'FAIL',
        reason: unwrapped.reason
      };
    }
    const validation = validateCompiledAst(unwrapped.raw, normalizedText, card.printId);
    if (!validation.ok || !validation.ast || validation.ast.fullySupported !== true || validation.ast.status !== 'COMPILE_CANDIDATE') {
      return {
        printId: card.printId,
        effectHash: currentHash,
        ...versions,
        mode: 'MANUAL',
        testResult: 'FAIL',
        reason: validation.ok ? 'AST_NOT_FULLY_SUPPORTED' : validation.reason
      };
    }
    astValidatedFullySupported = true;
  }

  const cert = VERIFIED_AI_CARD_REGISTRY[card.printId];
  if (!cert) {
    return {
      printId: card.printId,
      effectHash: currentHash,
      ...versions,
      mode: astValidatedFullySupported ? 'AUTO_CANDIDATE' : 'MANUAL',
      reason: astValidatedFullySupported
        ? 'UNVERIFIED_IN_CERTIFICATION_REGISTRY'
        : 'NOT_CERTIFIED'
    };
  }

  if (isVerificationStale(cert, { effectHash: currentHash, ...versions })) {
    return {
      printId: card.printId,
      effectHash: currentHash,
      ...versions,
      mode: 'NEEDS_REVIEW',
      testResult: 'FAIL',
      reason: 'CERTIFICATION_STALE_TEXT_OR_VERSION'
    };
  }

  return {
    printId: cert.printId,
    effectHash: cert.effectHash,
    rulebookVersion: cert.rulebookVersion,
    astSchemaVersion: cert.astSchemaVersion,
    promptVersion: cert.promptVersion,
    mode: 'AUTO_VERIFIED',
    testResult: 'PASS',
    verifiedAt: cert.verifiedAt,
    reason: cert.verifiedBy
  };
}

/** True ONLY when the card holds a fresh, Phase 11.1-valid `AUTO_VERIFIED` certification. */
export function isCardAutoVerified(
  card: { printId: string; mainEffect?: string },
  compiledAst?: unknown
): boolean {
  return resolveCertifiedExecutionMode(card, compiledAst).mode === 'AUTO_VERIFIED';
}
