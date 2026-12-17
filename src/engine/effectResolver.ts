import type { Card, CardInstance, DelayedEndPhaseAction, DelayedEndPhaseActionKind, GameState, ReactionWindow } from './types';
import { abortCombatIfParticipantsMissing, cleanupBattleModifiersInState } from './combatEngine';
import {
  applySummonCostHooks,
  changeAvatarControl,
  getColorlessGemInstanceIds,
  getEffectiveCost,
  getOriginalOwnerId,
  getRemainingAvatarSlots,
  hasUsedOncePerGame,
  isAvatarLockedByArthurThisTurn,
  isDeckToHandLockedByEffect,
  isPlayerInCriticalState,
  moveCardBetweenZones,
  normalizeCardNameText,
  recordOncePerGameUsage,
  validateAvatarSummonRules,
  validateAvatarZone,
  validateGameState,
  validateSacredTreasureControlLimit
} from './gameRules';
import { validateGemPayment } from './gemPayment';
import { runGameTransaction } from './gameTransaction';
import { isCardImmuneToSourceSymbol, preventTargeting } from './prevention';
import { appendGameEvents } from './gameEvents';
import { countDistinctNamedAvatarsInHell, isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { resolveDeckChoice, scoutCards, searchDeck } from './deckOperations';
import { beginHellChoice, resolveHellChoice } from './hellChoice';
import { avatarHasSymbol, calculateEffectiveColor, calculateEffectiveCost, calculateEffectiveSymbol, calculateNetPower, calculateSnapshotPower, cardMatchesDelimitedName, cardMatchesName, isOneForAllCard } from './layers';
import { checkModificationEquip } from './equipLegality';
import {
  advanceBt07027Resolution,
  applyKd01015DeckStep,
  cleanupResolvingMagicToHell,
  isKd01015EligibleAvatar
} from './modalContinuation';
import {
  evolveAvatarWithModTransfer,
  findEligiblePostdromeBattleTargets,
  isExactMigraineAvatar,
  isHeroWeaponModification,
  isKd04012TheEnd,
  shuffleCardsDeterministic
} from './evolveTransfer';

type EffectDestructionReactionOpener = (
  state: GameState,
  targetAvatar: CardInstance,
  actorId: string,
  sourceCardType?: Card['type'],
  sourceCardSymbol?: string
) => GameState;

let effectDestructionReactionOpener: EffectDestructionReactionOpener | null = null;

/** Registered by reactionEngine to open AVATAR_WOULD_BE_DESTROYED before effect destruction (Rule Book 3.2 p.24). */
export function registerEffectDestructionReactionOpener(opener: EffectDestructionReactionOpener): void {
  effectDestructionReactionOpener = opener;
}

type PostEffectDestructionReactionOpener = (
  state: GameState,
  destroyedAvatars: Array<{ instanceId: string; name: string; controllerId: string; cost: number; isOnlyOne?: boolean }>,
  actorId: string
) => GameState;

let postEffectDestructionReactionOpener: PostEffectDestructionReactionOpener | null = null;

/** Registered by reactionEngine to open AVATAR_DESTROYED after effect destruction (e.g., RM01-021 จ่ามะนาวแขนเหล็ก). */
export function registerPostEffectDestructionReactionOpener(opener: PostEffectDestructionReactionOpener): void {
  postEffectDestructionReactionOpener = opener;
}

type CombatEngagementTriggerApplier = (state: GameState) => GameState;

let combatEngagementTriggerApplier: CombatEngagementTriggerApplier | null = null;

/** Registered by combatKeywords so attack-redirection effects re-evaluate combat engagement triggers cleanly. */
export function registerCombatEngagementTriggerApplier(applier: CombatEngagementTriggerApplier): void {
  combatEngagementTriggerApplier = applier;
}

type MagicAbilityExecutor = (
  state: GameState,
  actorId: string,
  sourceCard: CardInstance,
  targetAvatarId?: string
) => { state: GameState; logs: string[] };

var magicAbilityExecutor: MagicAbilityExecutor | null = null;

/** Registered by abilityEngine so effects like BT09-031 can copy and execute a banished Magic card. */
export function registerMagicAbilityExecutor(executor: MagicAbilityExecutor): void {
  magicAbilityExecutor = executor;
}

type ImmediateLifeCardExecutor = (
  state: GameState,
  playerId: string,
  lifeCard: CardInstance
) => { state: GameState; logs: string[] };

var immediateLifeCardExecutor: ImmediateLifeCardExecutor | null = null;

/** Registered by abilityEngine so BT07-001 can flip a LIFE Card and activate its ability immediately in the same turn. */
export function registerImmediateLifeCardExecutor(executor: ImmediateLifeCardExecutor): void {
  immediateLifeCardExecutor = executor;
}

export type EffectCondition =
  | { kind: 'player_has_avatar'; playerId: string; nameIncludes: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_has_avatar_symbol'; playerId: string; symbol: string }
  | { kind: 'player_has_avatar_color'; playerId: string; color: string }
  | { kind: 'player_hell_count'; playerId: string; minimum: number; cardType?: string; nameIncludes?: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'; uniqueNames?: boolean }
  | { kind: 'player_zone_count'; playerId: string; zone: 'avatarZone' | 'constructZone' | 'magicZone' | 'hand' | 'lifeDeck' | 'hell'; comparison: 'at_least' | 'at_most' | 'equals'; value: number }
  | { kind: 'player_has_construct'; playerId: string; nameIncludes: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_is_critical'; playerId: string }
  | { kind: 'target_exists'; targetId: string }
  | { kind: 'face_up_life'; playerId: string; comparison: 'at_least' | 'at_most' | 'equals'; value: number; moreThanOpponent?: boolean }
  | { kind: 'power_threshold'; playerId: string; target: 'self' | 'any_own_avatar'; sourceInstanceId?: string; comparison: 'at_least' | 'at_most'; value: number }
  | { kind: 'cost_comparison'; playerId: string; sourceInstanceId?: string; comparison: 'less_than_self' | 'greater_than_self' | 'at_most'; value?: number };

export type EffectCost =
  | { kind: 'discard_from_hand'; playerId: string; instanceIds: string[] }
  | { kind: 'sacrifice_avatar'; playerId: string; instanceId: string }
  | { kind: 'pay_gem'; playerId: string; instanceIds: string[]; requiredAmount: number }
  | { kind: 'mill'; playerId: string; count: number }
  | { kind: 'banish_cards'; playerId: string; instanceIds: string[] }
  | { kind: 'flip_life'; playerId: string; face: 'up' | 'down'; count: number }
  | { kind: 'destroy_avatar_in_magic_zone'; playerId: string; instanceId: string };

export type EffectDefinition =
  | { kind: 'draw'; playerId: string; count: number }
  | {
      kind: 'modify_power';
      targetId: string;
      amount: number;
      layer?: 1 | 2 | 4;
      expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE';
      permanent?: boolean;
      scalePerHellCards?: { playerId: string; everyN: number; cardType?: string; nameIncludes?: string; uniqueNames?: boolean };
    }
  | { kind: 'schedule_avatar_destruction'; targetId: string; playerId: string }
  | { kind: 'set_power'; targetId: string; value: number; layer: 1 | 2 | 4; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE' }
  | { kind: 'change_symbol'; targetId: string; symbol: string; layer: 1 | 2; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE'; nullify?: boolean }
  | { kind: 'change_name'; targetId: string; name: string; layer: 1 | 2; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE'; permanent?: boolean }
  | { kind: 'flip_life'; playerId: string; face: 'up' | 'down'; count: number; allowWhileCritical?: boolean; random?: boolean }
  | { kind: 'search_to_hand'; playerId: string; instanceIds: string[]; name: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'; cardType: string; shuffle: boolean }
  | { kind: 'search_deck_or_hell_to_hand'; playerId: string; name: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'; cardType: string; count: number }
  | { kind: 'reset_power'; targetId: string }
  | { kind: 'destroy_avatar'; targetId: string; destructionReactionChecked?: boolean }
  | { kind: 'bounce_avatar'; targetId: string }
  | { kind: 'banish_avatar'; targetId: string }
  | { kind: 'destroy_construct' | 'bounce_construct' | 'banish_construct'; targetId: string }
  | { kind: 'return_to_deck'; instanceIds: string[]; position: 'shuffle' | 'top' | 'bottom'; opponentHandReveal?: { playerId: string; sourceCardName: string } }
  | { kind: 'sacrifice_avatar'; targetId: string }
  | {
      kind: 'scout_cards';
      playerId: string;
      count: number;
      destination?: 'hand' | 'hell' | 'deck';
      deckPosition?: 'top' | 'bottom';
      selectionMin?: number;
      selectionMax?: number;
      unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle';
      bottomOrderAllowed?: boolean;
      selectionFilter?: { types?: Card['type'][]; colors?: string[]; symbols?: string[]; namesIncludes?: string[] };
    }
  | { kind: 'mill'; playerId: string; count: number }
  | { kind: 'destroy_opponent_avatars'; actorId: string }
  | {
      kind: 'recover_from_hell';
      playerId: string;
      count: number;
      instanceIds: string[];
      destination: 'deck_top' | 'deck_bottom' | 'deck_shuffle' | 'hand' | 'banish' | 'magicZone';
      cardType?: 'Avatar' | 'Construct' | 'Magic' | 'ANY';
      magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
      color?: string;
      symbol?: string;
      names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }>;
      gemAtLeast?: number;
      costAtLeast?: number;
      costAtMost?: number;
      excludeOnlyOne?: boolean;
      hospitalRestrict?: boolean;
      destinationPlayerId?: string;
      renameTo?: string;
      setSymbolTo?: string;
    }
  | { kind: 'summon_from_hell'; playerId: string; instanceId: string; rested?: boolean; cardType?: 'Avatar'; names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }>; color?: string; symbol?: string; powerAtMost?: number; costAtLeast?: number; costAtMost?: number; textBoxIncludes?: string }
  | { kind: 'change_avatar_control'; targetId: string; controllerId: string }
  | { kind: 'change_avatar_control_temporary'; targetId: string; controllerId: string }
  | { kind: 'cancel_chain_entry'; targetId: string }
  | { kind: 'cancel_pending_magic' }
  | { kind: 'schedule_delayed_removal'; playerId: string; instanceId: string; zone: DelayedEndPhaseAction['expectedZone']; action: DelayedEndPhaseActionKind; timing: 'END_OF_CURRENT_TURN' | 'END_OF_ANY_TURN' | 'OPPONENT_NEXT_END_PHASE' }
  | { kind: 'cancel_attack' }
  | { kind: 'cancel_chain_ability'; targetScope: 'ANY_ABILITY' | 'LAST_WORDS' | 'DECK_TO_HAND_ABILITY'; playerId?: string }
  | { kind: 'reveal_opponent_hand'; viewerId: string; targetPlayerId: string }
  | { kind: 'grant_keyword'; targetId: string; playerId: string; keyword: string; expiresAtTurnNumberOffset?: number }
  | { kind: 'relocate_avatar_to_magic_zone'; targetId: string; controllerId: string }
  | { kind: 'schedule_delayed_summon'; targetId: string; playerId: string }
  | { kind: 'swap_cost_and_power'; targetId: string; expiresAt: 'END_OF_BATTLE' }
  | { kind: 'destroy_magic_or_land_card'; actorId: string }
  | { kind: 'bounce_avatar_from_magic_zone'; targetId: string; actorId: string }
  | { kind: 'suppress_ready_after_attack'; targetId: string }
  | { kind: 'reset_both_hands_and_draw'; count: number }
  | { kind: 'blank_avatar_abilities'; targetScope: 'ALL_FIELD' | 'SINGLE'; targetId?: string }
  | { kind: 'hospital_recover_from_hell'; playerId: string; instanceIds: string[] }
  | { kind: 'survival_book_summon'; sourceInstanceId: string; targetId: string; paymentIds?: string[] }
  | { kind: 'apply_alien_restriction_emblem'; playerId: string }
  | { kind: 'bt09_020_hand_summon'; sourceInstanceId: string; sacrificeIds: string[] }
  | { kind: 'gal_capture_opponent_avatar'; sourceInstanceId: string; targetId: string }
  | { kind: 'summon_servant_from_magic_zone'; targetId: string }
  | { kind: 'bt06_014_last_words_send_servant'; playerId: string; targetId?: string }
  | { kind: 'kd01_015_choice'; playerId: string; mode?: 1 | 2; hellTargetId?: string; deckTargetId?: string }
  | {
      kind: 'banish_from_hell';
      playerId: string;
      count: number;
      instanceIds: string[];
      cardType?: 'Avatar' | 'Construct' | 'Magic' | 'ANY';
      magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
      names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }>;
      costAtLeast?: number;
      costAtMost?: number;
      color?: string;
      symbol?: string;
    }
  | {
      kind: 'search_deck';
      playerId: string;
      count: number;
      instanceIds: string[];
      cardType?: 'Avatar' | 'Construct' | 'Magic';
      magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
      name?: { value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' };
      color?: string;
      symbol?: string;
      costAtLeast?: number;
      costAtMost?: number;
    }
  | { kind: 'return_to_hand'; targetId: string }
  | { kind: 'send_to_dark_dimension'; targetId: string }
  | { kind: 'create_token'; playerId: string; count: number; name: string; power?: number; color?: string; symbol?: string; rested?: boolean }
  | { kind: 'if_condition'; conditions: EffectCondition[]; thenEffects: EffectDefinition[]; elseEffects?: EffectDefinition[] }
  | { kind: 'kd04_020_battle_mod_recover'; playerId: string; hellTargetId?: string; battleTargetId?: string }
  | { kind: 'bt09_061_watch_battle_win'; targetId: string }
  | { kind: 'prevent_avatar_destruction'; targetId: string }
  | { kind: 'equip_from_hell_to_self'; playerId: string; hostId: string; nameIncludes: string; cardType?: 'Avatar'; excludeExactName?: string; hellTargetId?: string }
  | { kind: 'modify_power_if_battling_color'; sourceInstanceId: string; color: string; amount: number; expiresAt: 'END_OF_BATTLE' }
  | { kind: 'bt09_026_black_cat_ability'; sourceInstanceId: string; playerId: string; opponentPlayerId?: string }
  | { kind: 'bt11_003_negate_opponent_ability'; sourceInstanceId: string; playerId: string; exileAttachedIds?: string[] }
  | { kind: 'modify_power_per_named_avatar'; targetId: string; playerId: string; names: string[]; amountPerCard: number; expiresAt: 'END_OF_TURN' }
  | { kind: 'equip_self_from_hell'; playerId: string; sourceInstanceId: string; targetNames: string[]; hostTargetId?: string; exactTargetName?: boolean; millCount?: number }
  | { kind: 'change_battle_opponent_color'; sourceInstanceId: string; color: string; expiresAt: 'END_OF_BATTLE' }
  | { kind: 'bt11_024_penguin_hut_end_turn'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt11_057_shining_world'; playerId: string; selectedAvatarId: string; hellSummonId?: string }
  | { kind: 'bt11_064_evolve_sir_nat'; playerId: string; hostInstanceId: string; discardInstanceId?: string; deckTargetId?: string }
  | { kind: 'cc02_011_tutankhamun_juti'; playerId: string; mode?: 1 | 2; targetIds?: string[] }
  | { kind: 'sd06_014_go_monty'; playerId: string; targetId: string }
  | { kind: 'bt02_012_jack_juti'; playerId: string; deckTargetId?: string }
  | { kind: 'bt07_028_wake_self'; playerId: string; sourceAvatarId: string; sacrificeAvatarId: string }
  | { kind: 'kd02_001_hand_summon'; playerId: string; sourceCardId: string; discardInstanceIds: string[] }
  | { kind: 'kd02_001_board_wipe'; playerId: string; sourceAvatarId: string }
  | { kind: 'kd02_002_lilith_recover'; playerId: string; banishInstanceIds: string[]; recoverInstanceId?: string }
  | { kind: 'kd02_005_doctor_juti'; playerId: string; discardInstanceId?: string; hellSummonId?: string }
  | { kind: 'kd02_006_attack_mill'; playerId: string; sourceAvatarId: string }
  | { kind: 'kd02_014_blood_pact'; playerId: string }
  | { kind: 'kd02_020_hell_gate'; playerId: string; discardInstanceId: string; hellSummonId?: string }
  | { kind: 'virus_summon_from_dark_dimension'; playerId: string; sourceCardId: string; discardInstanceIds: string[] }
  | { kind: 'bt11_020_blaster_last_words'; playerId: string; sourceCardId: string; darkSummonIds?: string[] }
  | { kind: 'bt11_021_trojan_summon'; playerId: string; sourceCardId: string; debuffTargetId?: string; buffTargetId?: string }
  | { kind: 'bt11_022_creeper_attack'; playerId: string; sourceCardId: string; targetAvatarId?: string }
  | { kind: 'bt11_059_install_drive'; playerId: string; banishIds?: string[]; darkSummonId?: string }
  | { kind: 'bt11_060_hijack_react'; playerId: string; targetId: string; banishId?: string }
  | { kind: 'bt11_069_malware_zone'; playerId: string; banishId?: string }
  | { kind: 'bt09_030_lapine_hell_activate'; playerId: string; sourceCardId: string; preferSummonLucene?: boolean }
  | { kind: 'bt09_031_lucene_copy_magic'; playerId: string; discardInstanceId: string; banishMagicId: string; copiedTargetId?: string }
  | { kind: 'bt06_049_generals_secret_plan'; playerId: string; sacrificeIds?: string[]; deckSummonIds?: string[] }
  | { kind: 'bt08_039_rotc_king_scout'; playerId: string; sourceCardId: string; preferredSummonId?: string }
  | { kind: 'cc01_019_silent_lieutenant_lock'; playerId: string; sourceCardId: string; targetId: string }
  | { kind: 'bt05_074_free_summon_cost4'; playerId: string; handAvatarId?: string; color?: string }
  | { kind: 'set_avatar_rest'; targetId: string; rested: boolean; toggle?: boolean }
  | { kind: 'discard_cards'; playerId: string; count: number; random?: boolean; instanceIds?: string[] }
  | { kind: 'summon_from_hand'; playerId: string; instanceId: string; rested?: boolean }
  | { kind: 'grant_destruction_shield'; targetId: string; attackerPowerLessThan?: number; sourceCardType?: 'Magic'; combatOnly?: boolean }
  | { kind: 'grant_control_change_immunity'; targetId: string }
  | {
      kind: 'declare_alternative_win';
      winnerId: string;
      reason: string;
      condition?:
        | { kind: 'OPPONENT_FACEDOWN_LIFE_AT_MOST'; targetPlayerId: string; maxFacedown: number; fallbackFlipCount?: number }
        | { kind: 'DARK_DIMENSION_NAMED_COUNT_AT_LEAST'; playerId: string; nameIncludes: string; minCount: number }
        | { kind: 'SHINING_JOURNEY_TRIPTIKA'; playerId: string };
    }
  | {
      kind: 'guess_top_deck';
      casterPlayerId: string;
      targetPlayerId: string;
      sourceInstanceId?: string;
      sourceCardName?: string;
      scoutCount?: number;
      declaredGuess?: import('./types').TopDeckGuessType;
      onMatchEffects: EffectDefinition[];
      onMissEffects: EffectDefinition[];
      cleanupMagicToHell?: boolean;
    }
  | { kind: 'send_to_hell'; targetId: string }
  | { kind: 'bt05_059_black_code'; playerId: string; targetPlayerId?: string; sacrificeIds?: string[] }
  | { kind: 'super_air_plane_summon'; playerId: string; sourceInstanceId?: string }
  | { kind: 'cc03_019_mammoth_juti'; playerId: string; sourceInstanceId?: string; banishHellPlaneId?: string; deckPlaneId?: string }
  | { kind: 'cc03_019_mammoth_last_words'; playerId: string; sourceInstanceId?: string; returnToBottom?: boolean }
  | { kind: 'cc03_020_tony_juti'; playerId: string; sourceInstanceId?: string; darkPlaneId?: string }
  | { kind: 'cc03_044_bkk_moon'; playerId: string; targetId: string; sourceInstanceId?: string; planeInstanceId?: string; handSummonId?: string }
  | { kind: 'summon_from_deck'; playerId: string; instanceId?: string; nameIncludes?: string; banishTypeFromDeck?: Card['type']; banishInstanceId?: string; summonedByCardName?: string }
  | { kind: 'equip_modification'; playerId: string; sourceInstanceId: string; targetAvatarId: string; countsAsModificationMagic?: boolean }
  | { kind: 'bt01_042_ricky_counterfeiter'; playerId: string; sourceInstanceId?: string; targetId?: string }
  | { kind: 'bt10_038_attack_banish_top2'; playerId: string; sourceInstanceId?: string; targetPlayerId?: string }
  | { kind: 'bt06_022_hell_summon'; playerId: string; sourceInstanceId?: string; sacrificeIds?: string[] }
  | { kind: 'cc02_002_hell_summon'; playerId: string; sourceInstanceId?: string; discardInstanceId?: string }
  | { kind: 'prmo_114_hand_summon'; playerId: string; sourceInstanceId?: string; costInstanceIds: string[] }
  | { kind: 'bt06_023_sac_mill_summon_bank'; playerId: string; sourceInstanceId?: string; preferredSummonId?: string }
  | { kind: 'bt10_021_modal_search'; playerId: string; sourceInstanceId?: string; discardInstanceId?: string; mode?: 1 | 2; deckTargetId?: string }
  | { kind: 'bt07_058_bank_portal'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt12_056_discard_all_draw' }
  | { kind: 'sl02_003_attack_discard'; playerId: string; sourceInstanceId?: string; targetPlayerId?: string }
  | { kind: 'cc02_035_ecycle'; playerId: string; discardInstanceId?: string; hellTargetId?: string }
  | { kind: 'bt12_017_juti'; playerId: string; sourceInstanceId?: string; forcedRoll?: number; targetAvatarId?: string }
  | { kind: 'bt12_016_hitter_summon'; playerId: string; sourceInstanceId?: string; hellHimleinId?: string; deckTreasureId?: string }
  | { kind: 'bt12_065_himlein_redirect'; playerId: string; targetId: string }
  | { kind: 'bt09_032_wendigo_hand_summon'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt09_032_wendigo_wipe'; playerId: string; sourceInstanceId?: string; opponentPlayerId?: string; keepAvatarId?: string }
  | { kind: 'rm01_021_manao_hand_summon'; playerId: string; sourceInstanceId: string; paymentIds?: string[] }
  | { kind: 'mango_last_words_to_magic_zone'; playerId: string; sourceInstanceId: string; destroyedByActorId?: string; destroyedByCardName?: string }
  | { kind: 'bt10_040_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt10_041_end_phase'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt10_063_mango_roots'; playerId: string; targetId: string; sourceInstanceId?: string }
  | { kind: 'bt11_070_mango_land_recover'; playerId: string; sourceInstanceId?: string; hellTargetId?: string }
  | { kind: 'bt12_046_juti'; playerId: string; sourceInstanceId?: string; hellTargetId?: string }
  | { kind: 'bt12_047_attack_wake'; playerId: string; sourceInstanceId: string }
  | { kind: 'cc01_050_sd_plaza'; playerId: string; sourceInstanceId?: string }
  | { kind: 'cc03_021_hand_summon'; playerId: string; sourceInstanceId: string; costMagicZoneIds: string[] }
  | { kind: 'prmo_140_magic_zone_summon'; playerId: string; sourceInstanceId: string; costMagicZoneIds: string[] }
  | { kind: 'prmo_140_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'prmo_140_summon_from_magic_zone'; playerId: string; sourceInstanceId?: string; targetInstanceId: string }
  | { kind: 'prmo_153_juti'; playerId: string; sourceInstanceId?: string; targetAvatarId?: string }
  | { kind: 'bt02_006_rich_man_negate'; sourceInstanceId: string; playerId: string; giveCardId?: string }
  | { kind: 'bt03_057_expensive_kingdom_search'; playerId: string; sourceInstanceId?: string; discardInstanceId?: string; deckTargetId?: string }
  | { kind: 'bt10_003_modal_search'; playerId: string; sourceInstanceId?: string; discardInstanceId?: string; mode?: 1 | 2; deckTargetId?: string }
  | { kind: 'bt10_003_unite_buff'; playerId: string; sourceInstanceId: string; supporterCardName?: string }
  | { kind: 'bt10_013_juti'; playerId: string; sourceInstanceId?: string; deckTargetId?: string }
  | { kind: 'bt10_013_unite_summon'; playerId: string; sourceInstanceId: string; supporterCardName?: string }
  | { kind: 'bt10_032_hell_summon'; playerId: string; sourceInstanceId: string; discardInstanceId?: string }
  | { kind: 'bt10_047_unite_wake'; playerId: string; sourceInstanceId: string; supporterCardName?: string }
  | { kind: 'rm01_011_juti'; playerId: string; sourceInstanceId?: string; hellTargetId?: string }
  | { kind: 'rm01_011_mod_scout_mill'; playerId: string; sourceInstanceId: string }
  | { kind: 'cc03_049_on_equip_destroy_magic'; playerId: string; sourceInstanceId: string; targetId?: string }
  | { kind: 'cc03_049_attack_discard2_wake'; playerId: string; sourceInstanceId: string; discardInstanceIds?: string[] }
  | { kind: 'kd04_017_micro_plaza_search'; playerId: string; sourceInstanceId?: string; discardInstanceId?: string; deckTargetId?: string }
  | { kind: 'kd04_004_proto_migraine_evolve'; playerId: string; sourceInstanceId: string; deckTargetId?: string }
  | { kind: 'cc03_004_hand_summon_attach_mod'; playerId: string; sourceInstanceId: string; hellTargetId?: string }
  | { kind: 'cc03_004_battle_start_evolve'; playerId: string; sourceInstanceId: string; hellTargetId?: string }
  | { kind: 'cc01_045_shop_rule'; playerId: string; sourceInstanceId?: string }
  | { kind: 'kd04_001_critical_migraine_modal'; playerId: string; sourceInstanceId: string; banishInstanceIds: string[] }
  | { kind: 'kd04_012_grant_battle_all'; playerId: string; sourceInstanceId?: string; targetId?: string }
  | { kind: 'kd04_012_hell_exile_attach_mods'; playerId: string; sourceInstanceId: string; targetId?: string }
  | { kind: 'bt10_031_modal'; playerId: string; sourceInstanceId: string; exileMagicZoneId?: string }
  | { kind: 'bt07_027_bgn_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt12_042_juti_equip'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt07_061_end_show_bounce'; playerId: string; sourceInstanceId?: string; targetId: string }
  | { kind: 'cc01_046_zero_base_power'; playerId: string; sourceInstanceId?: string; targetId: string }
  | { kind: 'bt02_043_rps_destroy'; playerId: string; sourceInstanceId?: string }
  | { kind: 'cc03_001_shiva_juti'; playerId: string; sourceInstanceId?: string; summonTargetId?: string }
  | { kind: 'cc03_001_shiva_destroy_and_buff'; playerId: string; sourceInstanceId: string; destroyTargetId?: string; buffTargetId?: string }
  | { kind: 'cc03_003_indra_field_scout'; playerId: string; sourceInstanceId?: string; banishId?: string }
  | { kind: 'cc03_003_indra_hell_end'; playerId: string; sourceInstanceId: string; recoverTargetId?: string; discardTargetId?: string }
  | { kind: 'bt10_001_ganesha_negate'; playerId: string; sourceInstanceId: string; sacrificeAvatarId?: string }
  | { kind: 'bt09_001_shiva_wheelchair_summon'; playerId: string; sourceInstanceId: string; hellShivaId?: string; debuffTargetId?: string }
  | { kind: 'cc03_042_equivalent_exchange'; playerId: string; sourceInstanceId?: string; selectedIds?: string[] }
  | { kind: 'bt06_004_naga_match_power'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt07_001_flip_own_life_activate'; playerId: string; sourceInstanceId: string }
  | { kind: 'bt05_004_tristan_destroy_field'; playerId: string; sourceInstanceId: string; targetId?: string }
  | { kind: 'bt05_014_lancelot_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'rm01_006_arthur_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt10_057_one_two_two'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt01_020_shrine_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt03_044_pee_shrine'; playerId: string; sourceInstanceId?: string }
  | { kind: 'cc01_007_end_street_juti'; playerId: string; sourceInstanceId: string }
  | { kind: 'cc01_014_wutatu_equip'; playerId: string; sourceInstanceId: string; targetId?: string }
  | { kind: 'prmo_059_beam'; playerId: string; sourceInstanceId?: string; costInstanceId?: string; targetId?: string }
  | { kind: 'sd02_016_very_fat_man'; playerId: string; sourceInstanceId?: string; costInstanceIds?: string[] }
  | { kind: 'bt09_012_handsome_kui_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt09_013_handsome_hall_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'bt09_014_handsome_nai_juti'; playerId: string; sourceInstanceId?: string }
  | { kind: 'ody1_026_ricky_friend_juti'; playerId: string; sourceInstanceId?: string };

export type EffectPlanStep = { kind: 'cost'; cost: EffectCost } | { kind: 'effect'; effect: EffectDefinition };

export interface EffectPlan {
  actorId: string;
  conditions?: EffectCondition[];
  costs?: EffectCost[];
  effects: EffectDefinition[];
  /** Card type of the ability's source, matched against printed DESTRUCTION shield conditions. */
  sourceCardType?: string;
  /** Effective Symbol of the ability's source card, matched against symbol-immunity effects (e.g. BT12-068 Ascalon). */
  sourceCardSymbol?: string;
  /** Source card instanceId for Limbo/Magic-Zone cleanup when resolving modal/choice effects. */
  sourceInstanceId?: string;
  /** When present, resolves clause costs and effects in source order within one atomic transaction. */
  sequence?: EffectPlanStep[];
}

export interface EffectResolution {
  ok: boolean;
  state: GameState;
  logs: string[];
  reason?: string;
}

export interface EffectHandlerContext {
  state: GameState;
  plan: EffectPlan;
  effect: EffectDefinition;
}

export type EffectHandler = (context: EffectHandlerContext) => GameState | null;

const fail = (state: GameState, reason: string): EffectResolution => ({ ok: false, state, logs: [], reason });

function resolvePlanSourceSymbol(state: GameState, plan: EffectPlan, fallbackInstanceId?: string): string | undefined {
  if (plan.sourceCardSymbol) return plan.sourceCardSymbol;
  const sourceId = fallbackInstanceId ?? plan.sourceInstanceId;
  if (!sourceId) return undefined;
  const sourceCard = findAnyCardInState(state, sourceId);
  if (!sourceCard) return undefined;
  return calculateEffectiveSymbol(sourceCard) ?? sourceCard.card.symbol ?? undefined;
}

function findAvatar(state: GameState, instanceId: string): { playerId: string; avatar: CardInstance } | undefined {
  for (const playerId of state.playerOrder) {
    const avatar = state.players[playerId]?.avatarZone.find(item => item.instanceId === instanceId);
    if (avatar) return { playerId, avatar };
  }
  // Avatars relocated into a Magic Zone ("พี่หน่วง") remain Avatars: destruction
  // and POWER effects must still reach them there (คุณเก่งพลังช้าง BT07-024).
  for (const playerId of state.playerOrder) {
    const avatar = state.players[playerId]?.magicZone.find(item => item.instanceId === instanceId && item.card.type === 'Avatar');
    if (avatar) return { playerId, avatar };
  }
  return undefined;
}

function applyCost(state: GameState, cost: EffectCost): GameState | null {
  const player = state.players[cost.playerId];
  if (!player) return null;
  if (cost.kind === 'discard_from_hand') {
    if (cost.instanceIds.length === 0 || new Set(cost.instanceIds).size !== cost.instanceIds.length ||
      cost.instanceIds.some(id => !player.hand.some(card => card.instanceId === id))) return null;
    let next = state;
    for (const instanceId of cost.instanceIds) {
      const card = player.hand.find(item => item.instanceId === instanceId);
      if (!card) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId, actorId: cost.playerId, destination: 'hell', destinationPlayerId: getOriginalOwnerId(card), effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  }
  if (cost.kind === 'pay_gem') {
    if (!Number.isSafeInteger(cost.requiredAmount) || cost.requiredAmount < 1 ||
      cost.instanceIds.length === 0 || new Set(cost.instanceIds).size !== cost.instanceIds.length) return null;
    const selected = cost.instanceIds.map(id => player.hand.find(card => card.instanceId === id));
    if (selected.some(card => !card || (card.card.gem ?? 0) <= 0)) return null;
    const totalGem = (selected as CardInstance[]).reduce((sum, card) => sum + (card.card.gem ?? 0), 0);
    const minGem = Math.min(...(selected as CardInstance[]).map(card => card.card.gem ?? 0));
    if (totalGem < cost.requiredAmount || totalGem - minGem >= cost.requiredAmount) return null;
    let next = state;
    for (const card of selected as CardInstance[]) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: cost.playerId, destination: 'hell', destinationPlayerId: getOriginalOwnerId(card), effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  }
  if (cost.kind === 'mill') {
    if (!Number.isSafeInteger(cost.count) || cost.count < 1 || player.deck.length < cost.count) return null;
    let next = state;
    for (const card of player.deck.slice(0, cost.count)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: cost.playerId, destination: 'hell', destinationPlayerId: getOriginalOwnerId(card), effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  }
  if (cost.kind === 'banish_cards') {
    if (cost.instanceIds.length === 0 || new Set(cost.instanceIds).size !== cost.instanceIds.length) return null;
    let next = state;
    for (const instanceId of cost.instanceIds) {
      const card = findAnyCardInState(next, instanceId);
      if (!card || card.card.type === 'Life') return null;
      const moved = moveCardBetweenZones(next, {
        instanceId, actorId: cost.playerId, destination: 'darkDimension', destinationPlayerId: getOriginalOwnerId(card), effectMove: true, playerMandated: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  }
  if (cost.kind === 'flip_life') {
    if (!Number.isSafeInteger(cost.count) || cost.count < 1) return null;
    if (cost.face === 'down' && player.isCritical) return null;
    const eligible = player.lifeDeck.filter(card => cost.face === 'up' ? !card.isFaceUp : card.isFaceUp);
    if (eligible.length < cost.count) return null;
    let flipped = 0;
    const lifeDeck = player.lifeDeck.map(card => {
      if (flipped >= cost.count) return card;
      if (cost.face === 'up' ? !card.isFaceUp : card.isFaceUp) {
        flipped += 1;
        return { ...card, isFaceUp: cost.face === 'up' };
      }
      return card;
    });
    const isCritical = player.isCritical || lifeDeck.every(card => card.isFaceUp);
    return {
      ...state,
      players: { ...state.players, [cost.playerId]: { ...player, lifeDeck, isCritical } }
    };
  }
  if (cost.kind === 'destroy_avatar_in_magic_zone') {
    const avatar = player.magicZone.find(item => item.instanceId === cost.instanceId && item.card.type === 'Avatar');
    if (!avatar) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: avatar.instanceId, actorId: cost.playerId, destination: 'hell', destinationPlayerId: getOriginalOwnerId(avatar), effectMove: true, playerMandated: true
    });
    if (!moved.ok) return null;
    return moved.state;
  }
  const avatar = player.avatarZone.find(item => item.instanceId === cost.instanceId);
  if (!avatar) return null;
  const moved = moveCardBetweenZones(state, {
    instanceId: avatar.instanceId, actorId: cost.playerId, destination: 'hell', destinationPlayerId: getOriginalOwnerId(avatar), effectMove: true, playerMandated: true
  });
  if (!moved.ok) return null;
  return moved.state;
}

function matchesExpectedName(cardName: string, name: string, matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'): boolean {
  if (matching === 'EXACT_CARD_NAME') return cardName.trim() === name;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s\\p{P}])${escaped}(?=$|[\\s\\p{P}])`, 'u').test(cardName) ||
    (name.length >= 5 && cardName.includes(name));
}

function deterministicRandom(seedText: string): () => number {
  let seed = 2166136261;
  for (const char of seedText) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

export function evaluateEffectCondition(state: GameState, condition: EffectCondition): boolean {
  const player = 'playerId' in condition ? state.players[condition.playerId] : undefined;
  switch (condition.kind) {
    case 'player_has_avatar':
      return !!player?.avatarZone.some(avatar => condition.matching === 'EXACT_CARD_NAME'
        ? avatar.card.name.trim() === condition.nameIncludes
        : condition.matching === 'DELIMITED_WORD_SEQUENCE'
          ? matchesExpectedName(avatar.card.name, condition.nameIncludes, 'DELIMITED_WORD_SEQUENCE')
          : avatar.card.name.includes(condition.nameIncludes));
    case 'player_has_avatar_symbol':
      return !!player?.avatarZone.some(avatar => avatarHasSymbol(avatar, condition.symbol));
    case 'player_has_avatar_color':
      return !!player?.avatarZone.some(avatar => avatar.card.color === condition.color);
    case 'player_hell_count': {
      if (!player) return false;
      const matched = player.hell.filter(card => (condition.cardType === undefined || card.card.type === condition.cardType) &&
        (condition.nameIncludes === undefined || (condition.matching === 'EXACT_CARD_NAME'
          ? card.card.name.trim() === condition.nameIncludes
          : condition.matching === 'DELIMITED_WORD_SEQUENCE'
            ? matchesExpectedName(card.card.name, condition.nameIncludes, 'DELIMITED_WORD_SEQUENCE')
            : card.card.name.includes(condition.nameIncludes))));
      const count = condition.uniqueNames ? new Set(matched.map(c => c.card.name.trim())).size : matched.length;
      return count >= condition.minimum;
    }
    case 'player_zone_count': {
      if (!player) return false;
      const count = player[condition.zone].length;
      if (condition.comparison === 'at_least') return count >= condition.value;
      if (condition.comparison === 'at_most') return count <= condition.value;
      return count === condition.value;
    }
    case 'player_has_construct':
      return !!player && player.constructZone.some(construct => condition.matching === 'EXACT_CARD_NAME'
        ? construct.card.name.trim() === condition.nameIncludes
        : matchesExpectedName(construct.card.name, condition.nameIncludes, condition.matching ?? 'DELIMITED_WORD_SEQUENCE'));
    case 'player_is_critical':
      return !!player?.isCritical;
    case 'target_exists':
      return !!findAvatar(state, condition.targetId);
    case 'face_up_life': {
      if (!player) return false;
      const ownFaceUp = player.lifeDeck.filter(card => card.isFaceUp).length;
      const baseMatch = condition.comparison === 'at_least'
        ? ownFaceUp >= condition.value
        : condition.comparison === 'at_most'
          ? ownFaceUp <= condition.value
          : ownFaceUp === condition.value;
      if (!baseMatch) return false;
      if (!condition.moreThanOpponent) return true;
      const survivingOpponents = state.playerOrder
        .filter(id => id !== condition.playerId && !(state.eliminatedPlayerIds ?? []).includes(id))
        .map(id => state.players[id])
        .filter(Boolean);
      if (survivingOpponents.length === 0) return false;
      const maxOppFaceUp = Math.max(...survivingOpponents.map(opp => opp.lifeDeck.filter(c => c.isFaceUp).length));
      return ownFaceUp > maxOppFaceUp;
    }
    case 'power_threshold': {
      if (!player) return false;
      const targets = condition.target === 'self'
        ? player.avatarZone.filter(a => a.instanceId === condition.sourceInstanceId)
        : player.avatarZone;
      return targets.some(avatar => {
        const net = calculateNetPower(avatar);
        return condition.comparison === 'at_least' ? net >= condition.value : net <= condition.value;
      });
    }
    case 'cost_comparison': {
      if (!player) return false;
      const source = condition.sourceInstanceId ? findAnyCardInState(state, condition.sourceInstanceId) : undefined;
      const selfCost = source ? calculateEffectiveCost(source) : 0;
      const threshold = condition.value ?? selfCost;
      if (condition.comparison === 'less_than_self') {
        return player.avatarZone.some(a => calculateEffectiveCost(a) < selfCost);
      }
      if (condition.comparison === 'greater_than_self') {
        return player.avatarZone.some(a => calculateEffectiveCost(a) > selfCost);
      }
      return player.avatarZone.some(a => calculateEffectiveCost(a) <= threshold);
    }
  }
}

const defaultHandlers: Record<EffectDefinition['kind'], EffectHandler> = {
  draw: ({ state, plan, effect }) => {
    if (effect.kind !== 'draw' || !Number.isInteger(effect.count) || effect.count < 0) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceType = resolvePlanSourceType(state, plan);
    if (isDeckToHandLockedByEffect(state, effect.playerId, sourceType)) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_PREVENTED',
            description: `1 - 2 - 2: ไม่สามารถจั่วการ์ดจาก Deck ด้วยความสามารถของ ${sourceType ?? 'การ์ด'} ได้`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const deck = player.deck.filter(card => card.card.type !== 'Life');
    if (deck.length < effect.count) return null;
    let next = state;
    for (const card of deck.slice(0, effect.count)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId, destination: 'hand',
        destinationPlayerId: effect.playerId, effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      const recipient = next.players[effect.playerId];
      next = { ...next, players: { ...next.players, [effect.playerId]: {
        ...recipient, hand: recipient.hand.map(item => item.instanceId === card.instanceId ? { ...item, isFaceUp: true } : item)
      } } };
    }
    return recomputeContinuousEffects(next);
  },
  schedule_avatar_destruction: ({ state, plan, effect }) => {
    if (effect.kind !== 'schedule_avatar_destruction' || !effect.targetId) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId !== effect.playerId) return null;
    return { ...state, players: { ...state.players, [found.playerId]: {
      ...state.players[found.playerId], avatarZone: state.players[found.playerId].avatarZone.map(avatar =>
        avatar.instanceId === effect.targetId ? { ...avatar, destroyAtEndPhase: { playerId: effect.playerId, turnNumber: state.turnNumber } } : avatar)
    } } };
  },
  modify_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'modify_power' || !Number.isFinite(effect.amount)) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    let delta = effect.amount;
    if (effect.scalePerHellCards) {
      const scale = effect.scalePerHellCards;
      const sourcePlayer = state.players[scale.playerId];
      if (!sourcePlayer) return null;
      const matched = sourcePlayer.hell.filter(c =>
        (!scale.cardType || c.card.type === scale.cardType) &&
        (!scale.nameIncludes || c.card.name.includes(scale.nameIncludes))
      );
      const count = scale.uniqueNames ? new Set(matched.map(c => c.card.name.trim())).size : matched.length;
      const units = Math.floor(count / Math.max(1, scale.everyN));
      delta = effect.amount * units;
      if (delta === 0) return state;
    }
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer ?? 1, powerMod: delta, sourceCardId: `effect-${effect.targetId}-${state.eventLog.length}`,
        ...(effect.permanent ? {} : { expiresAt: effect.expiresAt ?? 'END_OF_TURN' })
      }]
    });
    return { ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } };
  },
  set_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'set_power' || !Number.isFinite(effect.value)) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer, powerMod: 0, powerSet: effect.value,
        sourceCardId: `effect-${effect.targetId}-${state.eventLog.length}`,
        expiresAt: effect.expiresAt ?? 'END_OF_TURN'
      }]
    });
    return { ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } };
  },
  change_symbol: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_symbol' || (!effect.nullify && !effect.symbol.trim())) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer,
        powerMod: 0,
        ...(effect.nullify ? { symbolNullified: true } : { symbolMod: effect.symbol }),
        sourceCardId: `effect-symbol-${effect.targetId}-${state.eventLog.length}`,
        expiresAt: effect.expiresAt ?? 'END_OF_TURN'
      }]
    });
    return recomputeContinuousEffects({ ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } });
  },
  change_name: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_name' || !effect.name.trim()) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      ...(effect.permanent ? { nameOverride: effect.name.trim() } : {}),
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer,
        powerMod: 0,
        nameMod: effect.name.trim(),
        sourceCardId: `effect-name-${effect.targetId}-${state.eventLog.length}`,
        ...(effect.permanent ? {} : { expiresAt: effect.expiresAt ?? 'END_OF_TURN' })
      }]
    });
    return recomputeContinuousEffects({ ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } });
  },
  flip_life: ({ state, plan, effect }) => {
    if (effect.kind !== 'flip_life' || !Number.isSafeInteger(effect.count) || effect.count < 1) return null;
    const player = state.players[effect.playerId];
    if (!player || (effect.face === 'down' && player.isCritical && !effect.allowWhileCritical)) return null;
    const eligible = player.lifeDeck.filter(card => card.isFaceUp !== (effect.face === 'up'));
    if (eligible.length < effect.count) return null;
    // "สุ่มคว่ำ" (ไอ นีด เมดิก): the flipped card is chosen randomly (deterministic seed).
    const selected = effect.random
      ? (() => {
          const pool = [...eligible];
          const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:random-flip:${effect.playerId}`);
          for (let index = pool.length - 1; index > 0; index -= 1) {
            const swapIndex = Math.floor(random() * (index + 1));
            [pool[index], pool[swapIndex]] = [pool[swapIndex], pool[index]];
          }
          return pool.slice(0, effect.count);
        })()
      : eligible.slice(0, effect.count);
    const selectedIds = new Set(selected.map(card => card.instanceId));
    const nextLifeDeck = player.lifeDeck.map(card => selectedIds.has(card.instanceId)
      ? { ...card, isFaceUp: effect.face === 'up' } : card);
    const allFaceUp = nextLifeDeck.length > 0 && nextLifeDeck.every(card => card.isFaceUp);
    const next = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          lifeDeck: nextLifeDeck,
          isCritical: player.isCritical || allFaceUp
        }
      }
    };
    const withEvents = effect.face === 'up' ? appendGameEvents(next, selected.map((card, index) => ({
      type: 'LIFE_REVEALED' as const, instanceId: card.instanceId, playerId: effect.playerId,
      actorId: plan.actorId, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:life-revealed:${card.instanceId}:${index}`
    }))) : next;
    return recomputeContinuousEffects(withEvents);
  },
  search_to_hand: ({ state, plan, effect }) => {
    if (effect.kind !== 'search_to_hand' || !state.players[effect.playerId] ||
      new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    if (isDeckToHandLockedByEffect(state, effect.playerId, resolvePlanSourceType(state, plan))) return null;
    const owner = state.players[effect.playerId];
    if (effect.instanceIds.length === 0) {
      const matches = owner.deck.filter(
        card =>
          card.card.type === effect.cardType &&
          matchesExpectedName(card.nameOverride ?? card.card.name, effect.name, effect.matching)
      );
      const sourceMagicId = plan.sourceInstanceId;
      const hasResolvingMagic = Boolean(
        sourceMagicId && owner.magicZone.some(card => card.instanceId === sourceMagicId)
      );
      if (matches.length === 0) {
        let next = state;
        if (effect.shuffle) {
          const shuffledDeck = shuffleCardsDeterministic(
            owner.deck,
            `${state.id}:${state.turnNumber}:${state.eventLog.length}:search-to-hand-miss:${effect.name}`
          );
          next = {
            ...next,
            players: {
              ...next.players,
              [effect.playerId]: { ...next.players[effect.playerId], deck: shuffledDeck }
            }
          };
          next = appendGameEvents(next, [{
            type: 'DECK_SHUFFLED',
            playerId: effect.playerId,
            cardCount: shuffledDeck.length,
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:search-to-hand-miss-shuffle:${effect.name}`
          }]);
        }
        if (hasResolvingMagic && sourceMagicId) {
          next = cleanupResolvingMagicToHell(next, plan.actorId, sourceMagicId);
        }
        return recomputeContinuousEffects({
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `ไม่พบ ${effect.cardType} "${effect.name}" ใน Deck${effect.shuffle ? ' — สับ Deck' : ''}`,
              actorId: plan.actorId
            }
          ]
        });
      }
      const expectedRevision = (state.stateRevision ?? 0) + 1;
      return {
        ...state,
        stateRevision: expectedRevision,
        pendingDeckChoice: {
          kind: 'SEARCH',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: effect.playerId,
          candidateInstanceIds: matches.map(c => c.instanceId),
          minSelect: 1,
          maxSelect: 1,
          destination: 'hand',
          unselectedDeckPosition: effect.shuffle ? 'shuffle' : 'bottom',
          expectedRevision
        },
        ...(hasResolvingMagic && sourceMagicId
          ? {
              pendingChoiceContinuation: {
                kind: 'MAGIC_CLEANUP_TO_HELL' as const,
                actorId: plan.actorId,
                sourceCardInstanceId: sourceMagicId
              }
            }
          : {})
      };
    }
    const selected = effect.instanceIds.map(id => owner.deck.find(card => card.instanceId === id));
    if (selected.some(card => !card || card.card.type !== effect.cardType || !matchesExpectedName(card.nameOverride ?? card.card.name, effect.name, effect.matching))) return null;
    let next = state;
    for (const card of selected as CardInstance[]) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId, destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(card), effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    if (effect.shuffle) {
      const player = next.players[effect.playerId];
      const deck = [...player.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:${effect.instanceIds.join(',')}`);
      for (let index = deck.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(random() * (index + 1));
        [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
      }
      next = { ...next, players: { ...next.players, [effect.playerId]: { ...player, deck } } };
      next = appendGameEvents(next, [{ type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-search-shuffle:${effect.instanceIds.join(',')}` }]);
    }
    return recomputeContinuousEffects(next);
  },
  reset_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'reset_power') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    return { ...state, players: { ...state.players, [found.playerId]: {
      ...player, avatarZone: player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
        ...avatar, layerModifiers: avatar.layerModifiers.filter(modifier => modifier.sourceCardId.startsWith('aura-') || modifier.sourceCardId.startsWith('continuous:'))
      })
    } } };
  },
  destroy_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'destroy_avatar') return null;
    // BT07-024's จุติ destroys an Avatar sitting in our Magic Zone, not only
    // Avatars on the Avatar Zones.
    const onAvatarZone = findAvatar(state, effect.targetId);
    const wasOnAvatarZone = Boolean(onAvatarZone && state.players[onAvatarZone.playerId]?.avatarZone.some(a => a.instanceId === effect.targetId));
    const found = onAvatarZone ??
      state.playerOrder.flatMap(playerId => (state.players[playerId]?.magicZone ?? [])
        .filter(item => item.instanceId === effect.targetId)
        .map(item => ({ playerId, avatar: item })))[0];
    if (!found) return null;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan);
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, sourceCardSymbol);
    if (targeting.prevented) return targeting.state;
    // Rule Book 3.2 p.24: before an Avatar on Avatar Zone is destroyed by an effect,
    // allow destruction-prevention React Magic (e.g. BT01-040 หมอมาแล้วววว) or
    // activated destruction shields to respond unless an automatic shield handles it.
    if (
      wasOnAvatarZone &&
      !effect.destructionReactionChecked &&
      !state.reactionWindow &&
      effectDestructionReactionOpener
    ) {
      const hasAutomaticShield = found.avatar.preventionShields?.some(shield =>
        shield.kind === 'DESTRUCTION' && (shield.mode ?? 'AUTOMATIC') === 'AUTOMATIC' && shield.usesRemaining !== 0
      );
      if (!hasAutomaticShield) {
        const reactionState = effectDestructionReactionOpener(
          state,
          found.avatar,
          plan.actorId,
          plan.sourceCardType as Card['type'] | undefined,
          sourceCardSymbol
        );
        if (reactionState !== state) return reactionState;
      }
    }
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const sourceCardName = sourceCard ? (sourceCard.nameOverride ?? sourceCard.card.name) : undefined;
    const preventionContext = (plan.sourceCardType || sourceCardSymbol)
      ? {
          ...(plan.sourceCardType ? { sourceCardType: plan.sourceCardType } : {}),
          ...(sourceCardSymbol ? { sourceCardSymbol } : {})
        }
      : undefined;
    const movement = moveCardBetweenZones(state, {
      instanceId: effect.targetId, actorId: plan.actorId, destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true, cause: 'EFFECT',
      ...(sourceCardName ? { sourceCardName } : {}),
      ...(preventionContext ? { preventionContext } : {})
    });
    if (!movement.ok) return null;
    const actuallyDestroyed =
      wasOnAvatarZone &&
      !movement.state.pendingDestructionReplacement &&
      !movement.state.players[found.playerId]?.avatarZone.some(a => a.instanceId === found.avatar.instanceId);
    if (actuallyDestroyed && postEffectDestructionReactionOpener && !movement.state.reactionWindow) {
      return postEffectDestructionReactionOpener(
        movement.state,
        [{
          instanceId: found.avatar.instanceId,
          name: found.avatar.nameOverride ?? found.avatar.card.name,
          controllerId: found.avatar.controllerId,
          cost: calculateEffectiveCost(found.avatar),
          isOnlyOne: found.avatar.card.isOnlyOne
        }],
        plan.actorId
      );
    }
    return movement.state;
  },
  bounce_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'bounce_avatar') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const movement = moveCardBetweenZones(state, {
      instanceId: effect.targetId, actorId: plan.actorId, destination: 'hand',
      destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true
    });
    if (!movement.ok) return null;
    const owner = movement.state.players[getOriginalOwnerId(found.avatar)];
    if (!owner) return null;
    return { ...movement.state, players: { ...movement.state.players, [owner.id]: {
      ...owner,
      hand: owner.hand.map(item => item.instanceId === found.avatar.instanceId
        ? { ...item, isRested: false, layerModifiers: [], attachedInstances: [] }
        : item)
    } } };
  },
  banish_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'banish_avatar') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const movement = moveCardBetweenZones(state, {
      instanceId: effect.targetId, actorId: plan.actorId, destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true, cause: 'EFFECT'
    });
    return movement.ok ? movement.state : null;
  },
  destroy_construct: ({ state, plan, effect }) => {
    if (effect.kind !== 'destroy_construct' && effect.kind !== 'bounce_construct' && effect.kind !== 'banish_construct') return null;
    const found = state.playerOrder.flatMap(playerId => state.players[playerId].constructZone)
      .find(card => card.instanceId === effect.targetId && card.card.type === 'Construct');
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType);
    if (targeting.prevented) return targeting.state;
    const destination = effect.kind === 'bounce_construct' ? 'hand' : effect.kind === 'banish_construct' ? 'darkDimension' : 'hell';
    const moved = moveCardBetweenZones(state, { instanceId: found.instanceId, actorId: plan.actorId,
      destination, destinationPlayerId: getOriginalOwnerId(found), effectMove: true, cause: 'EFFECT' });
    return moved.ok ? moved.state : null;
  },
  bounce_construct: ({ state, plan, effect }) => defaultHandlers.destroy_construct({ state, plan, effect }),
  banish_construct: ({ state, plan, effect }) => defaultHandlers.destroy_construct({ state, plan, effect }),
  return_to_deck: ({ state, plan, effect }) => {
    if (effect.kind !== 'return_to_deck') return null;
    if (effect.opponentHandReveal) {
      const opp = state.players[effect.opponentHandReveal.playerId];
      if (!opp || opp.hand.length === 0) return null;
      const moveRevealedHandCard = (chosen: CardInstance): GameState | null => {
        if (chosen.card.type === 'Life') return null;
        const ownerId = getOriginalOwnerId(chosen);
        const moved = moveCardBetweenZones(state, {
          instanceId: chosen.instanceId,
          actorId: plan.actorId,
          destination: 'deck',
          destinationPlayerId: ownerId,
          deckPosition: effect.position === 'bottom' ? 'bottom' : 'top',
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        const deckOwner = moved.state.players[ownerId];
        let next = deckOwner
          ? {
              ...moved.state,
              players: {
                ...moved.state.players,
                [ownerId]: {
                  ...deckOwner,
                  deck: deckOwner.deck.map(item =>
                    item.instanceId === chosen.instanceId ? { ...item, isFaceUp: false } : item
                  )
                }
              }
            }
          : moved.state;
        next = recomputeContinuousEffects(next);
        return {
          ...next,
          pendingHandReveal: {
            id: `card-reveal-top-${opp.id}-${next.turnNumber}-${next.eventLog.length}-${chosen.instanceId}`,
            kind: 'CARD_REVEAL',
            viewerId: plan.actorId,
            targetPlayerId: opp.id,
            sourceCardName: effect.opponentHandReveal!.sourceCardName,
            cards: [{ ...chosen, isFaceUp: true }],
            totalHandCount: 1,
            turnNumber: next.turnNumber,
            expectedRevision: next.stateRevision ?? 0
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT',
              description: `${effect.opponentHandReveal!.sourceCardName}: ${opp.name} แสดงการ์ด "${chosen.card.name}" (${chosen.card.type}) จากบนมือและนำไปไว้บนสุดของ Deck`,
              actorId: plan.actorId
            }
          ]
        };
      };
      if (effect.instanceIds.length === 1) {
        const chosen = opp.hand.find(c => c.instanceId === effect.instanceIds[0]);
        return chosen ? moveRevealedHandCard(chosen) : null;
      }
      if (effect.instanceIds.length !== 0) return null;
      if (opp.hand.length === 1) {
        return moveRevealedHandCard(opp.hand[0]);
      }
      if (
        state.pendingDeckChoice ||
        state.pendingHellChoice ||
        state.pendingModalChoice ||
        state.pendingTopDeckGuess ||
        state.pendingDeckSearchVerification ||
        state.pendingEndPhaseDiscardPlayerId ||
        state.pendingExitPrevention ||
        state.pendingDestructionReplacement ||
        state.reactionWindow
      ) {
        return null;
      }
      const expectedRevision = (state.stateRevision ?? 0) + 1;
      return {
        ...state,
        stateRevision: expectedRevision,
        pendingModalChoice: {
          kind: 'OPPONENT_HAND_REVEAL_TO_DECK_TOP',
          playerId: opp.id,
          actorId: plan.actorId,
          authorizedViewerId: opp.id,
          ...(plan.sourceInstanceId ? { sourceCardInstanceId: plan.sourceInstanceId } : {}),
          sourceCardName: effect.opponentHandReveal.sourceCardName,
          promptLabel: 'เลือกการ์ด 1 ใบจากบนมือเพื่อแสดงและนำไปไว้บนสุดของ Deck',
          options: opp.hand.map((card, idx) => ({
            index: idx + 1,
            label: `${card.card.name} (${card.card.type})`,
            legal: true
          })),
          optionCardIds: Object.fromEntries(opp.hand.map((card, idx) => [idx + 1, card.instanceId])),
          expectedRevision
        }
      };
    }
    if (effect.instanceIds.length === 0 || new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    const fieldAndPrivateCards = state.playerOrder.flatMap(playerId => state.players[playerId].avatarZone.concat(state.players[playerId].constructZone, state.players[playerId].magicZone, state.players[playerId].hell, state.players[playerId].hand));
    const selected = effect.instanceIds.map(id => fieldAndPrivateCards.find(card => card.instanceId === id));
    if (selected.some(card => !card || card.card.type === 'Life')) return null;
    const owners = new Set((selected as CardInstance[]).map(getOriginalOwnerId));
    if (owners.size !== 1) return null;
    const ownerId = [...owners][0];
    const moveOrder = effect.position === 'top' ? [...effect.instanceIds].reverse() : effect.instanceIds;
    let next = state;
    for (const instanceId of moveOrder) {
      const moved = moveCardBetweenZones(next, { instanceId, actorId: plan.actorId,
        destination: 'deck', destinationPlayerId: ownerId, effectMove: true,
        deckPosition: effect.position === 'top' ? 'top' : 'bottom' });
      if (!moved.ok) return null;
      next = moved.state;
    }
    if (effect.position !== 'shuffle') return recomputeContinuousEffects(next);
    const player = next.players[ownerId];
    const deck = [...player.deck];
    const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:return:${effect.instanceIds.join(',')}`);
    for (let index = deck.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
    }
    const shuffled = { ...next, players: { ...next.players, [player.id]: { ...player, deck } } };
    return recomputeContinuousEffects(appendGameEvents(shuffled, [{ type: 'DECK_SHUFFLED', playerId: player.id, cardCount: deck.length,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-return-shuffle:${effect.instanceIds.join(',')}` }]));
  },
  sacrifice_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'sacrifice_avatar') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId !== plan.actorId) return null;
    const moved = moveCardBetweenZones(state, { instanceId: effect.targetId, actorId: plan.actorId,
      destination: 'hell', destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true, playerMandated: true });
    return moved.ok ? moved.state : null;
  },
  scout_cards: ({ state, plan, effect }) => {
    if (effect.kind !== 'scout_cards') return null;
    const actor = state.players[plan.actorId];
    if (plan.sourceCardType === 'Avatar' && actor?.activeActionLocks?.blockAvatarScout) return null;
    if (effect.destination === 'hand' && isDeckToHandLockedByEffect(state, effect.playerId, resolvePlanSourceType(state, plan))) {
      return null;
    }
    const owner = state.players[effect.playerId];
    if (!owner) return null;
    // SD06-019 วัดคู่บ้านคู่เมือง: increases scout count of own Constructs by +2 while on Construct Zone.
    const isConstructSource = plan.sourceCardType === 'Construct' ||
      Boolean(plan.sourceInstanceId && owner.constructZone.some(c => c.instanceId === plan.sourceInstanceId));
    const constructScoutBonus = isConstructSource
      ? owner.constructZone.reduce((sum, cons) => {
          const match = (cons.card.mainEffect ?? '').match(/ความสามารถ\s*สอดแนม\s*ของ\s*Construct\s*ฝ่ายเรา\s*เพิ่มขึ้น\s*(\d+)\s*ใบ/);
          return sum + (match ? Number(match[1]) : 0);
        }, 0)
      : 0;
    const effectiveCount = Math.min(owner.deck.length, effect.count + constructScoutBonus);
    let selectableInstanceIds: string[] | undefined;
    if (effect.selectionFilter) {
      const filter = effect.selectionFilter;
      selectableInstanceIds = owner.deck.slice(0, effectiveCount)
        .filter(card =>
          (!filter.types || filter.types.includes(card.card.type)) &&
          (!filter.colors || filter.colors.includes(card.card.color)) &&
          (!filter.symbols || filter.symbols.some(sym => (calculateEffectiveSymbol(card) ?? '').includes(sym))) &&
          (!filter.namesIncludes || filter.namesIncludes.some(name => cardMatchesName(card, name, false)))
        )
        .map(card => card.instanceId);
    }
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const scoutSourceName = sourceCard && cardMatchesName(sourceCard, 'สุวรรณ', false) ? 'สุวรรณ' : undefined;
    const scoutSourceIsMigraineAvatar = Boolean(
      sourceCard &&
      sourceCard.card.type === 'Avatar' &&
      cardMatchesName(sourceCard, 'ไมเกรน', false)
    );
    const result = scoutCards(state, effect.playerId, effectiveCount, {
      ...(effect.destination ? { destination: effect.destination } : {}),
      ...(effect.deckPosition ? { selectedDeckPosition: effect.deckPosition } : {}),
      ...(effect.destination && effect.selectionMin !== undefined ? { minSelect: effect.selectionMin } : {}),
      ...(effect.destination && effect.selectionMax !== undefined ? { maxSelect: effect.selectionMax } : {}),
      ...(effect.destination && effect.unselectedDeckPosition ? { unselectedDeckPosition: effect.unselectedDeckPosition } : {}),
      ...(effect.destination && effect.bottomOrderAllowed ? { bottomOrderAllowed: true } : {}),
      ...(effect.destination && selectableInstanceIds !== undefined ? { selectableInstanceIds } : {}),
      ...(effect.destination === 'deck' && effect.deckPosition === 'top' ? { topOrderAllowed: true } : {}),
      ...(scoutSourceName ? { scoutSourceName } : {}),
      ...(scoutSourceIsMigraineAvatar ? { scoutSourceIsMigraineAvatar: true } : {})
    });
    if (!result.ok) return null;
    if (effect.destination) return result.state;
    const pending = result.state.pendingDeckChoice;
    if (!pending) return result.state;
    const completed = resolveDeckChoice(result.state, effect.playerId, [], pending.expectedRevision);
    return completed.ok ? completed.state : null;
  },
  mill: ({ state, plan, effect }) => {
    if (effect.kind !== 'mill' || !Number.isSafeInteger(effect.count) || effect.count < 0) return null;
    const actor = state.players[plan.actorId];
    if (plan.sourceCardType === 'Avatar' && actor?.activeActionLocks?.blockAvatarMill) return null;
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const resolvedSourceCardType = sourceCard?.card.type
      ?? (plan.sourceCardType === 'Avatar' || plan.sourceCardType === 'Construct' || plan.sourceCardType === 'Magic' || plan.sourceCardType === 'Life' || plan.sourceCardType === 'Token'
        ? plan.sourceCardType
        : undefined);
    return executeMillWithHooks(state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: effect.count,
      sourceCardName: sourceCard?.card.name,
      sourceCardType: resolvedSourceCardType
    });
  },
  destroy_opponent_avatars: ({ state, plan, effect }) => {
    if (effect.kind !== 'destroy_opponent_avatars' || effect.actorId !== plan.actorId) return null;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan);
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const sourceCardName = sourceCard ? (sourceCard.nameOverride ?? sourceCard.card.name) : undefined;
    let next = state;
    const destroyedAvatars: Array<{ instanceId: string; name: string; controllerId: string; cost: number; isOnlyOne?: boolean }> = [];
    for (const playerId of state.playerOrder) {
      if (playerId === effect.actorId) continue;
      const avatars = [...(next.players[playerId]?.avatarZone ?? [])];
      for (const avatar of avatars) {
        if (isCardImmuneToSourceSymbol(avatar, sourceCardSymbol)) continue;
        const moved = moveCardBetweenZones(next, {
          instanceId: avatar.instanceId, actorId: plan.actorId, destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(avatar), effectMove: true, cause: 'EFFECT',
          ...(sourceCardName ? { sourceCardName } : {}),
          ...(plan.sourceCardType || sourceCardSymbol ? { preventionContext: { ...(plan.sourceCardType ? { sourceCardType: plan.sourceCardType } : {}), ...(sourceCardSymbol ? { sourceCardSymbol } : {}) } } : {})
        });
        if (!moved.ok) return null;
        next = moved.state;
        if (!next.players[playerId]?.avatarZone.some(a => a.instanceId === avatar.instanceId)) {
          destroyedAvatars.push({
            instanceId: avatar.instanceId,
            name: avatar.nameOverride ?? avatar.card.name,
            controllerId: avatar.controllerId,
            cost: calculateEffectiveCost(avatar),
            isOnlyOne: avatar.card.isOnlyOne
          });
        }
      }
    }
    if (destroyedAvatars.length > 0 && postEffectDestructionReactionOpener && !next.reactionWindow && !next.pendingDestructionReplacement) {
      next = postEffectDestructionReactionOpener(next, destroyedAvatars, plan.actorId);
    }
    return next;
  },
  recover_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'recover_from_hell' || !Number.isInteger(effect.count) || effect.count < 1 ||
      (effect.instanceIds.length !== 0 && effect.instanceIds.length !== effect.count) || new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    const player = state.players[effect.playerId];
    if (effect.instanceIds.length === 0) {
      const choice = beginHellChoice(state, {
        effectKind: 'recover_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: effect.count,
        cardType: effect.cardType ?? 'ANY',
        names: effect.names,
        magicSubtype: effect.magicSubtype,
        color: effect.color,
        symbol: effect.symbol,
        gemAtLeast: effect.gemAtLeast,
        costAtLeast: effect.costAtLeast,
        costAtMost: effect.costAtMost,
        excludeOnlyOne: effect.excludeOnlyOne,
        destination: effect.destination,
        destinationPlayerId: effect.destinationPlayerId,
        renameTo: effect.renameTo,
        setSymbolTo: effect.setSymbolTo,
        ...(effect.hospitalRestrict ? { hospitalRestrict: true } : {})
      });
      return choice.ok ? choice.state : null;
    }
    if (!player) return null;
    const cards = effect.instanceIds.map(id => player.hell.find(card => card.instanceId === id));
    if (cards.some(card => !card || card.card.type === 'Life')) return null;
    if (effect.cardType && effect.cardType !== 'ANY' && cards.some(card => card!.card.type !== effect.cardType)) return null;
    if (effect.magicSubtype && cards.some(card => card!.card.subtype !== effect.magicSubtype)) return null;
    if (effect.color && cards.some(card => card!.card.color !== effect.color)) return null;
    if (effect.symbol && cards.some(card => !(calculateEffectiveSymbol(card!) ?? card!.card.symbol ?? '').includes(effect.symbol!))) return null;
    if (effect.gemAtLeast !== undefined && cards.some(card => (card!.card.gem ?? 0) < effect.gemAtLeast!)) return null;
    if (effect.costAtLeast !== undefined && cards.some(card => (card!.card.cost ?? 0) < effect.costAtLeast!)) return null;
    if (effect.costAtMost !== undefined && cards.some(card => (card!.card.cost ?? 0) > effect.costAtMost!)) return null;
    if (effect.excludeOnlyOne && cards.some(card => card!.card.isOnlyOne)) return null;
    if (effect.names?.length && cards.some(card => !effect.names!.some(ref => matchesExpectedName(card!.card.name, ref.value, ref.matching)))) return null;
    let next = state;
    const shuffledOwners = new Set<string>();
    const hospitalRestrictedNames: string[] = [];
    for (const card of cards as CardInstance[]) {
      const toDeck = effect.destination === 'deck_top' || effect.destination === 'deck_bottom' || effect.destination === 'deck_shuffle';
      const magicDestPlayerId = effect.destinationPlayerId ?? plan.actorId;
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId,
        destination: toDeck ? 'deck'
          : effect.destination === 'banish' ? 'darkDimension'
          : effect.destination === 'magicZone' ? 'magicZone'
          : 'hand',
        destinationPlayerId: effect.destination === 'magicZone' ? magicDestPlayerId : getOriginalOwnerId(card),
        effectMove: true,
        ...(toDeck ? { deckPosition: effect.destination === 'deck_top' ? 'top' as const : 'bottom' as const } : {})
      });
      if (!moved.ok) return null;
      next = moved.state;
      if (effect.hospitalRestrict && effect.destination === 'hand') {
        hospitalRestrictedNames.push(normalizeCardNameText(card.card.name));
      }
      if (toDeck) {
        const owner = next.players[getOriginalOwnerId(card)];
        next = { ...next, players: { ...next.players, [owner.id]: {
          ...owner, deck: owner.deck.map(item => item.instanceId === card.instanceId ? { ...item, isFaceUp: false } : item)
        } } };
        if (effect.destination === 'deck_shuffle') shuffledOwners.add(owner.id);
      } else if (effect.destination === 'magicZone') {
        const targetOwner = next.players[magicDestPlayerId];
        next = { ...next, players: { ...next.players, [targetOwner.id]: {
          ...targetOwner, magicZone: targetOwner.magicZone.map(item => item.instanceId === card.instanceId
            ? {
              ...item,
              isFaceUp: true,
              isRested: false,
              layerModifiers: [],
              ...(effect.renameTo ? { nameOverride: effect.renameTo } : {}),
              ...(effect.setSymbolTo ? { symbolOverride: effect.setSymbolTo } : {})
            }
            : item)
        } } };
      }
    }
    if (hospitalRestrictedNames.length > 0) {
      const actor = next.players[plan.actorId];
      if (!actor) return null;
      const updatedMap = { ...(actor.hospitalRestrictedCardNamesThisTurn ?? {}) };
      for (const normalizedName of hospitalRestrictedNames) {
        updatedMap[normalizedName] = next.turnNumber;
      }
      next = {
        ...next,
        players: {
          ...next.players,
          [plan.actorId]: {
            ...actor,
            hospitalRestrictedCardNamesThisTurn: updatedMap
          }
        }
      };
    }
    for (const ownerId of shuffledOwners) {
      const owner = next.players[ownerId];
      if (!owner) continue;
      const deck = [...owner.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:recover-shuffle:${effect.instanceIds.join(',')}`);
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      next = appendGameEvents(
        { ...next, players: { ...next.players, [ownerId]: { ...owner, deck } } },
        [{
          type: 'DECK_SHUFFLED',
          playerId: ownerId,
          cardCount: deck.length,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:recover-hell-shuffle:${effect.instanceIds.join(',')}`
        }]
      );
    }
    return next;
  },
  change_avatar_control: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_avatar_control') return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const moved = changeAvatarControl(state, plan.actorId, effect.targetId, effect.controllerId);
    return moved.ok ? moved.state : null;
  },
  change_avatar_control_temporary: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_avatar_control_temporary') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId === effect.controllerId) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const previousControllerId = found.avatar.controllerId;
    const moved = changeAvatarControl(state, plan.actorId, effect.targetId, effect.controllerId);
    if (!moved.ok) return null;
    // The change lasts until the End Phase of the current turn (Rule Book 3.2
    // "จนจบเทิร์น"); turnEngine restores the previous controller from this record.
    const remaining = (moved.state.temporaryControlChanges ?? [])
      .filter(entry => !(entry.instanceId === effect.targetId && entry.turnNumber === state.turnNumber));
    return {
      ...moved.state,
      temporaryControlChanges: [...remaining, {
        instanceId: effect.targetId,
        previousControllerId,
        temporaryControllerId: effect.controllerId,
        turnNumber: state.turnNumber
      }]
    };
  },
  cancel_chain_entry: ({ state, effect }) => {
    if (effect.kind !== 'cancel_chain_entry' || !state.reactionWindow) return null;
    let found = false;
    const chain = (state.reactionWindow.chain ?? []).map(entry => {
      if ((entry.entryType === 'TRIGGER_ABILITY' || entry.entryType === 'ACTIVATED_ABILITY') &&
        (entry.sourceCardId === effect.targetId || entry.triggerId === effect.targetId)) {
        found = true;
        return { ...entry, cancelled: true };
      }
      return entry;
    });
    return found ? { ...state, reactionWindow: { ...state.reactionWindow, chain } } : null;
  },
  cancel_pending_magic: ({ state, plan, effect }) => {
    if (effect.kind !== 'cancel_pending_magic' || !state.reactionWindow) return null;
    const isProtectedCard = (card: Card) =>
      Boolean(card.ruleTextProtected) ||
      /#\s*(?:ไม่สามารถถูกยกเลิกได้|ห้ามยกเลิก|การ(?:ใช้งาน|ใช้)การ์ดใบนี้ไม่สามารถถูกยกเลิกได้|ผลของการ์ดใบนี้ไม่สามารถถูกยกเลิกได้)|(?:^|\n)\s*#[^\n]*(?:ยกเลิกไม่ได้|ห้ามยกเลิก)/.test(
        card.mainEffect ?? ''
      );
    const pending = state.reactionWindow.pendingAction;
    if (pending?.type === 'RESOLVE_MAGIC') {
      if (isProtectedCard(pending.sourceCard.card)) return null;
      const target = pending.sourceCard;
      const ownerId = target.originalOwnerId ?? target.ownerId;
      const moved = moveCardBetweenZones(state, {
        instanceId: target.instanceId, actorId: plan.actorId, destination: 'hell', destinationPlayerId: ownerId, effectMove: true
      });
      if (!moved.ok || !moved.state.reactionWindow) return null;
      const next = {
        ...moved.state,
        reactionWindow: { ...moved.state.reactionWindow, pendingAction: undefined }
      };
      return appendGameEvents(next, [{
        type: 'ACTION_CANCELLED', actorId: plan.actorId, targetInstanceId: target.instanceId, targetKind: 'MAGIC_PLAY',
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-cancel-magic:${target.instanceId}:${plan.actorId}`
      }]);
    }
    return null;
  },
  schedule_delayed_removal: ({ state, plan, effect }) => {
    if (effect.kind !== 'schedule_delayed_removal') return null;
    if (!state.players[effect.playerId]) return null;
    const currentTurnPlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    const opponentIds = state.playerOrder.filter(id => id !== effect.playerId);
    const nextSeatId = state.playerOrder.length > 0
      ? state.playerOrder[(state.currentTurnPlayerIndex + 1) % state.playerOrder.length]
      : undefined;
    const nextOpponentId = nextSeatId && nextSeatId !== effect.playerId ? nextSeatId : (opponentIds[0] ?? 'ANY');
    const triggerPlayerId = effect.timing === 'END_OF_ANY_TURN'
      ? 'ANY'
      : effect.timing === 'OPPONENT_NEXT_END_PHASE'
        ? (currentTurnPlayerId && currentTurnPlayerId !== effect.playerId ? currentTurnPlayerId : nextOpponentId)
        : effect.playerId;
    const dueTurnNumber = effect.timing === 'OPPONENT_NEXT_END_PHASE' && currentTurnPlayerId === effect.playerId
      ? state.turnNumber + 1
      : state.turnNumber;
    const entry: DelayedEndPhaseAction = {
      id: `delayed-end-${effect.instanceId}-${state.turnNumber}-${state.eventLog.length}-${state.pendingDelayedEndPhaseActions?.length ?? 0}`,
      instanceId: effect.instanceId,
      actorId: plan.actorId,
      expectedZone: effect.zone,
      action: effect.action,
      triggerPlayerId,
      dueTurnNumber
    };
    const next: GameState = {
      ...state,
      pendingDelayedEndPhaseActions: [...(state.pendingDelayedEndPhaseActions ?? []), entry]
    };
    return appendGameEvents(next, [{
      type: 'EFFECT_RESOLVED',
      actorId: plan.actorId,
      effectKind: 'schedule_delayed_removal',
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:schedule-delayed:${effect.instanceId}:${plan.actorId}`
    }]);
  },
  cancel_attack: ({ state, plan, effect }) => {
    if (effect.kind !== 'cancel_attack') return null;
    const battle = state.battleContext;
    const pending = state.reactionWindow?.pendingAction;
    const isBattlePending = pending?.type === 'START_ATTACK' || pending?.type === 'RESOLVE_COMBAT' || pending?.type === 'RESOLVE_LIFE_ATTACK';
    if (!battle && !isBattlePending) return null;
    const attackerId = (battle?.attackerInstanceId
      ?? (pending && 'attackerInstanceId' in pending ? String((pending as { attackerInstanceId?: string }).attackerInstanceId ?? '') : ''))
      || (pending && 'attackerId' in pending ? String((pending as { attackerId?: string }).attackerId ?? '') : '');
    const targetId = battle?.targetInstanceId
      ?? (pending && 'targetInstanceId' in pending ? ((pending as { targetInstanceId?: string }).targetInstanceId ? String((pending as { targetInstanceId?: string }).targetInstanceId) : undefined) : undefined)
      ?? (pending && 'targetId' in pending ? ((pending as { targetId?: string }).targetId ? String((pending as { targetId?: string }).targetId) : undefined) : undefined);
    const attackerOwner = (attackerId ? findAvatar(state, attackerId)?.playerId : undefined)
      ?? state.playerOrder[state.currentTurnPlayerIndex]
      ?? plan.actorId;
    let next: GameState = {
      ...state,
      battleContext: undefined,
      ...(state.reactionWindow && isBattlePending
        ? { reactionWindow: { ...state.reactionWindow, pendingAction: undefined } }
        : {}),
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'ATTACK_CANCELLED',
          description: `การโจมตีถูกยกเลิก (${attackerId || 'unknown'})`,
          actorId: plan.actorId
        }
      ]
    };
    next = cleanupBattleModifiersInState(next);
    const baseSeq = next.gameEvents?.length ?? 0;
    return appendGameEvents(next, [
      {
        type: 'ATTACK_CANCELLED',
        actorId: plan.actorId,
        playerId: attackerOwner,
        attackerId,
        ...(targetId ? { targetId } : {}),
        ...(battle?.targetType ? { targetType: battle.targetType } : {}),
        eventId: `${state.id}:${baseSeq}:attack-cancelled:${attackerId}:${plan.actorId}`
      },
      {
        type: 'BATTLE_ENDED',
        attackerId,
        targetId: targetId ?? battle?.targetPlayerId ?? '',
        playerId: attackerOwner,
        ...(battle?.targetType && battle.targetType !== 'PENDING' ? { targetType: battle.targetType } : {}),
        ...(battle?.targetPlayerId ? { targetPlayerId: battle.targetPlayerId } : {}),
        eventId: `${state.id}:${baseSeq + 1}:battle-ended-cancelled:${attackerId}:${plan.actorId}`
      },
      {
        type: 'EFFECT_RESOLVED',
        actorId: plan.actorId,
        effectKind: 'cancel_attack',
        eventId: `${state.id}:${baseSeq + 2}:effect-cancel-attack:${plan.actorId}`
      }
    ]);
  },
  cancel_chain_ability: ({ state, plan, effect }) => {
    if (effect.kind !== 'cancel_chain_ability' || !state.reactionWindow) return null;
    const window = state.reactionWindow;
    const isProtectedCard = (card: Card) =>
      Boolean(card.ruleTextProtected) ||
      /#\s*(?:ไม่สามารถถูกยกเลิกได้|ห้ามยกเลิก|การ(?:ใช้งาน|ใช้)การ์ดใบนี้ไม่สามารถถูกยกเลิกได้|ผลของการ์ดใบนี้ไม่สามารถถูกยกเลิกได้)|(?:^|\n)\s*#[^\n]*(?:ยกเลิกไม่ได้|ห้ามยกเลิก)/.test(
        card.mainEffect ?? ''
      );
    const matchesTextScope = (card: Card, triggerKind?: string): boolean => {
      const text = card.mainEffect ?? '';
      if (effect.targetScope === 'ANY_ABILITY') return true;
      if (effect.targetScope === 'LAST_WORDS') {
        return triggerKind === 'LAST_WORDS' || /คำสั่งเสีย/.test(text);
      }
      if (effect.targetScope === 'DECK_TO_HAND_ABILITY') {
        if (card.type !== 'Avatar' && card.type !== 'Magic') return false;
        return /(?:นำ|เลือก|ค้นหา|จั่ว|หยิบ)[^\n]{0,80}(?:จาก(?:\s*ใน)?\s*Deck|บนสุดของ\s*Deck)[^\n]{0,40}ขึ้นมือ|จั่วการ์ด/.test(text)
          || /(?:จาก(?:\s*ใน)?\s*Deck)[^\n]{0,60}ขึ้นมือ/.test(text);
      }
      return false;
    };

    const chain = window.chain ?? [];
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const entry = chain[i];
      if (entry.entryType === 'REACT_MAGIC') {
        const entryActorId = entry.playerId;
        if (effect.playerId && entryActorId !== effect.playerId) continue;
        if (!effect.playerId && entryActorId === plan.actorId) continue;
        const entryCard = entry.sourceCard;
        if (isProtectedCard(entryCard.card)) continue;
        if (!matchesTextScope(entryCard.card)) continue;
        const ownerId = entryCard.originalOwnerId ?? entryCard.ownerId;
        let next = state;
        if (findAnyCardInState(next, entryCard.instanceId)) {
          const moved = moveCardBetweenZones(next, {
            instanceId: entryCard.instanceId,
            actorId: plan.actorId,
            destination: 'hell',
            destinationPlayerId: ownerId,
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
        }
        const remainingChain: ReactionWindow['chain'] = chain.filter((_, idx) => idx !== i);
        next = {
          ...next,
          reactionWindow: { ...(next.reactionWindow ?? window), chain: remainingChain },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'ABILITY_CANCELLED',
              description: `ความสามารถของ "${entryCard.card.name}" ถูกยกเลิก`,
              actorId: plan.actorId
            }
          ]
        };
        const baseSeq = next.gameEvents?.length ?? 0;
        return appendGameEvents(next, [
          {
            type: 'ACTION_CANCELLED',
            actorId: plan.actorId,
            targetInstanceId: entryCard.instanceId,
            targetKind: 'MAGIC_PLAY',
            eventId: `${state.id}:${baseSeq}:cancel-chain-magic:${entryCard.instanceId}:${plan.actorId}`
          },
          {
            type: 'EFFECT_RESOLVED',
            actorId: plan.actorId,
            effectKind: 'cancel_chain_ability',
            eventId: `${state.id}:${baseSeq + 1}:effect-cancel-chain-ability:${plan.actorId}`
          }
        ]);
      } else {
        if (entry.cancelled) continue;
        if (effect.playerId && entry.controllerId !== effect.playerId) continue;
        if (!effect.playerId && entry.controllerId === plan.actorId) continue;
        const entryCard = findAnyCardInState(state, entry.sourceCardId);
        if (!entryCard) continue;
        if (isProtectedCard(entryCard.card)) continue;
        const triggerKind = entry.triggerId.includes('LAST_WORDS') || entry.respondedTo?.type === 'AVATAR_DESTROYED'
          ? 'LAST_WORDS'
          : undefined;
        if (!matchesTextScope(entryCard.card, triggerKind)) continue;
        const updatedChain: ReactionWindow['chain'] = chain.map((item, idx) =>
          idx === i && item.entryType !== 'REACT_MAGIC' ? { ...item, cancelled: true } : item
        );
        const next: GameState = {
          ...state,
          reactionWindow: { ...window, chain: updatedChain },
          eventLog: [
            ...state.eventLog,
            {
              timestamp: Date.now(),
              type: 'ABILITY_CANCELLED',
              description: `ความสามารถของ "${entryCard.card.name}" ถูกยกเลิก`,
              actorId: plan.actorId
            }
          ]
        };
        const baseSeq = next.gameEvents?.length ?? 0;
        return appendGameEvents(next, [
          {
            type: 'ACTION_CANCELLED',
            actorId: plan.actorId,
            targetInstanceId: entryCard.instanceId,
            targetKind: 'ABILITY',
            eventId: `${state.id}:${baseSeq}:cancel-chain-ability:${entryCard.instanceId}:${plan.actorId}`
          },
          {
            type: 'EFFECT_RESOLVED',
            actorId: plan.actorId,
            effectKind: 'cancel_chain_ability',
            eventId: `${state.id}:${baseSeq + 1}:effect-cancel-chain-ability:${plan.actorId}`
          }
        ]);
      }
    }

    const pending = window.pendingAction;
    if (pending && 'sourceCard' in pending && pending.sourceCard) {
      const pendingCard = pending.sourceCard;
      const pendingActorId = 'playerId' in pending ? pending.playerId : ('actorId' in pending ? pending.actorId : pendingCard.controllerId);
      const matchesActor = effect.playerId ? pendingActorId === effect.playerId : pendingActorId !== plan.actorId;
      const pendingTrigger = 'triggerEvent' in pending ? String((pending as { triggerEvent?: string }).triggerEvent ?? '') : undefined;
      if (matchesActor && !isProtectedCard(pendingCard.card) && matchesTextScope(pendingCard.card, pendingTrigger)) {
        let next = state;
        if (pending.type === 'RESOLVE_MAGIC') {
          const ownerId = pendingCard.originalOwnerId ?? pendingCard.ownerId;
          const onStack = findAnyCardInState(next, pendingCard.instanceId);
          if (onStack) {
            const moved = moveCardBetweenZones(next, {
              instanceId: pendingCard.instanceId,
              actorId: plan.actorId,
              destination: 'hell',
              destinationPlayerId: ownerId,
              effectMove: true
            });
            if (!moved.ok) return null;
            next = moved.state;
          }
        }
        if (!next.reactionWindow) return null;
        next = {
          ...next,
          reactionWindow: { ...next.reactionWindow, pendingAction: undefined },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'ABILITY_CANCELLED',
              description: `ความสามารถของ "${pendingCard.card.name}" ถูกยกเลิก`,
              actorId: plan.actorId
            }
          ]
        };
        const baseSeq = next.gameEvents?.length ?? 0;
        return appendGameEvents(next, [
          {
            type: 'ACTION_CANCELLED',
            actorId: plan.actorId,
            targetInstanceId: pendingCard.instanceId,
            targetKind: pending.type === 'RESOLVE_MAGIC' ? 'MAGIC_PLAY' : 'ABILITY',
            eventId: `${state.id}:${baseSeq}:cancel-pending-ability:${pendingCard.instanceId}:${plan.actorId}`
          },
          {
            type: 'EFFECT_RESOLVED',
            actorId: plan.actorId,
            effectKind: 'cancel_chain_ability',
            eventId: `${state.id}:${baseSeq + 1}:effect-cancel-pending-ability:${plan.actorId}`
          }
        ]);
      }
    }
    return null;
  },
  reveal_opponent_hand: ({ state, plan, effect }) => {
    if (effect.kind !== 'reveal_opponent_hand' || effect.viewerId === effect.targetPlayerId) return null;
    const viewer = state.players[effect.viewerId];
    const targetPlayer = state.players[effect.targetPlayerId];
    if (!viewer || !targetPlayer) return null;
    const revealedCards = targetPlayer.hand.map(card => ({ ...card, isFaceUp: true }));
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const next: GameState = {
      ...state,
      pendingHandReveal: {
        id: `hand-reveal-${effect.targetPlayerId}-${state.turnNumber}-${state.eventLog.length}`,
        viewerId: effect.viewerId,
        targetPlayerId: effect.targetPlayerId,
        sourceCardName: sourceCard?.card.name ?? 'Reveal Hand',
        cards: revealedCards,
        totalHandCount: targetPlayer.hand.length,
        turnNumber: state.turnNumber,
        expectedRevision: state.stateRevision ?? 0
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'HAND_REVEALED',
          description: `${viewer.name} เปิดดูการ์ดบนมือของ ${targetPlayer.name} (${targetPlayer.hand.length} ใบ)`,
          actorId: plan.actorId
        }
      ]
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return appendGameEvents(next, [
      {
        type: 'HAND_REVEALED',
        viewerId: effect.viewerId,
        targetPlayerId: effect.targetPlayerId,
        count: targetPlayer.hand.length,
        eventId: `${state.id}:${baseSeq}:hand-revealed:${effect.targetPlayerId}:${effect.viewerId}`
      },
      {
        type: 'EFFECT_RESOLVED',
        actorId: plan.actorId,
        effectKind: 'reveal_opponent_hand',
        eventId: `${state.id}:${baseSeq + 1}:effect-reveal-hand:${plan.actorId}`
      }
    ]);
  },
  summon_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'summon_from_hell') return null;
    if (!effect.instanceId && effect.cardType === 'Avatar') {
      const choice = beginHellChoice(state, {
        effectKind: 'summon_from_hell', playerId: effect.playerId, actorId: plan.actorId, authorizedViewerId: plan.actorId,
        count: 1, cardType: 'Avatar', names: effect.names, color: effect.color, symbol: effect.symbol,
        powerAtMost: effect.powerAtMost, costAtLeast: effect.costAtLeast, costAtMost: effect.costAtMost,
        textBoxIncludes: effect.textBoxIncludes,
        destination: 'avatarZone', rested: effect.rested
      });
      return choice.ok ? choice.state : null;
    }
    const player = state.players[effect.playerId];
    const card = player?.hell.find(item => item.instanceId === effect.instanceId && item.card.type === 'Avatar');
    if (!player || !card) return null;
    if (effect.color && card.card.color !== effect.color) return null;
    if (effect.textBoxIncludes && !(card.card.mainEffect ?? '').includes(effect.textBoxIncludes)) return null;
    if (effect.symbol && !(calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) return null;
    if (effect.powerAtMost !== undefined && card.card.power > effect.powerAtMost) return null;
    if (effect.costAtLeast !== undefined && (card.card.cost ?? 0) < effect.costAtLeast) return null;
    if (effect.costAtMost !== undefined && (card.card.cost ?? 0) > effect.costAtMost) return null;
    if (/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '')) return null;
    if (validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'hell' }) !== null) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: effect.instanceId, actorId: plan.actorId, destination: 'avatarZone',
      destinationPlayerId: effect.playerId, effectMove: true
    });
    if (!moved.ok) return null;
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const updated = moved.state.players[effect.playerId];
    return recomputeContinuousEffects({ ...moved.state, players: { ...moved.state.players, [effect.playerId]: {
      ...updated, avatarZone: updated.avatarZone.map(item => item.instanceId === effect.instanceId
        ? {
            ...item,
            isFaceUp: true,
            isRested: effect.rested ?? false,
            layerModifiers: [],
            ...(sourceCard && sourceCard.instanceId !== item.instanceId ? { summonedByCardName: sourceCard.card.name } : {})
          }
        : item)
    } } });
  },
  grant_keyword: ({ state, plan, effect }) => {
    if (effect.kind !== 'grant_keyword') return null;
    const applyGrant = (avatar: CardInstance): CardInstance => ({
      ...avatar,
      keywordGrants: [...(avatar.keywordGrants ?? []), {
        keyword: effect.keyword,
        sourceCardId: `grant:${effect.targetId || effect.playerId}:${state.eventLog.length}`,
        ...(effect.expiresAtTurnNumberOffset ? { expiresAtTurnNumber: state.turnNumber + effect.expiresAtTurnNumberOffset } : {})
      }]
    });
    if (effect.targetId) {
      const found = findAvatar(state, effect.targetId);
      if (!found) return null;
      const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
      if (targeting.prevented) return targeting.state;
      const player = state.players[found.playerId];
      return { ...state, players: { ...state.players, [found.playerId]: {
        ...player, avatarZone: player.avatarZone.map(avatar => avatar.instanceId === effect.targetId ? applyGrant(avatar) : avatar)
      } } };
    }
    // "all_own_avatars": every Avatar controlled by the granting player.
    const player = state.players[effect.playerId];
    if (!player) return null;
    return { ...state, players: { ...state.players, [effect.playerId]: {
      ...player, avatarZone: player.avatarZone.map(applyGrant)
    } } };
  },
  relocate_avatar_to_magic_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'relocate_avatar_to_magic_zone') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const controller = state.players[effect.controllerId];
    if (!controller) return null;
    // Relocation is not destruction: moveCardBetweenZones detects betweenAvatarAndMagicZone,
    // preserves DESTRUCTION shields, drops attached Modifications to owner Hell, and sets controllerId.
    const movement = moveCardBetweenZones(state, {
      instanceId: effect.targetId,
      actorId: plan.actorId,
      destination: 'magicZone',
      destinationPlayerId: effect.controllerId,
      effectMove: true
    });
    if (!movement.ok) return null;
    return recomputeContinuousEffects(movement.state);
  },
  schedule_delayed_summon: ({ state, effect }) => {
    if (effect.kind !== 'schedule_delayed_summon' || !effect.targetId) return null;
    const inMagicZone = state.playerOrder.some(playerId =>
      state.players[playerId]?.magicZone.some(card => card.instanceId === effect.targetId));
    if (!inMagicZone) return null;
    return { ...state, pendingDelayedSummons: [
      ...(state.pendingDelayedSummons ?? []).filter(entry => entry.instanceId !== effect.targetId),
      { instanceId: effect.targetId, playerId: effect.playerId, registeredTurnNumber: state.turnNumber }
    ] };
  },
  swap_cost_and_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'swap_cost_and_power') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType);
    if (targeting.prevented) return targeting.state;
    const currentPower = calculateNetPower(found.avatar);
    const currentCost = calculateEffectiveCost(found.avatar);
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: 4 as const, powerMod: 0, powerSet: currentCost, costSet: currentPower,
        sourceCardId: `effect-swap-${effect.targetId}-${state.eventLog.length}`,
        expiresAt: effect.expiresAt
      }]
    });
    return { ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } };
  },
  destroy_magic_or_land_card: ({ state, effect }) => {
    if (effect.kind !== 'destroy_magic_or_land_card') return null;
    // Deterministic AUTO mode priority ("เลือกปฏิบัติ"): destroy a card in an
    // opponent's Magic Zone first; only when no opponent Magic Zone card exists
    // does mode 2 destroy the Land Magic Zone card. All-or-nothing otherwise.
    for (const playerId of state.playerOrder) {
      if (playerId === effect.actorId) continue;
      const card = state.players[playerId]?.magicZone[0];
      if (!card) continue;
      const targeting = preventTargeting(state, effect.actorId, card.instanceId);
      if (targeting.prevented) return targeting.state;
      const moved = moveCardBetweenZones(state, {
        instanceId: card.instanceId, actorId: effect.actorId, destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card), effectMove: true, cause: 'EFFECT'
      });
      return moved.ok ? moved.state : null;
    }
    const land = state.landMagicZone;
    if (!land) return null;
    const targeting = preventTargeting(state, effect.actorId, land.instanceId);
    if (targeting.prevented) return targeting.state;
    const moved = moveCardBetweenZones(state, {
      instanceId: land.instanceId, actorId: effect.actorId, destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(land), effectMove: true, cause: 'EFFECT'
    });
    return moved.ok ? moved.state : null;
  },
  bounce_avatar_from_magic_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'bounce_avatar_from_magic_zone') return null;
    let target: CardInstance | undefined;
    if (effect.targetId) {
      target = state.playerOrder.flatMap(playerId => state.players[playerId].magicZone)
        .find(card => card.instanceId === effect.targetId && card.card.type === 'Avatar');
    }
    if (!target) {
      // Deterministic AUTO ("คำสั่งเสีย"): the opponent returns the most recently
      // relocated Avatar from the actor's Magic Zone to its owner's hand.
      const candidates = state.players[effect.actorId]?.magicZone.filter(card => card.card.type === 'Avatar') ?? [];
      target = candidates[candidates.length - 1];
    }
    if (!target) return null;
    const targeting = preventTargeting(state, plan.actorId, target.instanceId);
    if (targeting.prevented) return targeting.state;
    const moved = moveCardBetweenZones(state, {
      instanceId: target.instanceId, actorId: plan.actorId, destination: 'hand',
      destinationPlayerId: getOriginalOwnerId(target), effectMove: true
    });
    if (!moved.ok) return null;
    const ownerId = getOriginalOwnerId(target);
    const owner = moved.state.players[ownerId];
    if (!owner) return null;
    return { ...moved.state, players: { ...moved.state.players, [ownerId]: {
      ...owner,
      hand: owner.hand.map(item => item.instanceId === target!.instanceId
        ? { ...item, isRested: false, layerModifiers: [], attachedInstances: [] }
        : item)
    } } };
  },
  suppress_ready_after_attack: ({ state, effect }) => {
    if (effect.kind !== 'suppress_ready_after_attack' || !effect.targetId) return null;
    for (const playerId of state.playerOrder) {
      const player = state.players[playerId];
      if (!player) continue;
      const avatarZone = player.avatarZone.map(avatar => {
        if (!avatar.attachedInstances.some(attached => attached.instanceId === effect.targetId)) return avatar;
        return { ...avatar, readySuppressTurn: state.turnNumber };
      });
      if (avatarZone.some((avatar, index) => avatar !== player.avatarZone[index])) {
        return { ...state, players: { ...state.players, [playerId]: { ...player, avatarZone } } };
      }
    }
    return null;
  },
  search_deck_or_hell_to_hand: ({ state, effect }) => {
    if (effect.kind !== 'search_deck_or_hell_to_hand') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const matches = (card: CardInstance) => card.card.type === effect.cardType &&
      matchesExpectedName(card.card.name, effect.name, effect.matching);
    // Deterministic AUTO Deck-or-Hell search: the Deck is searched first; the
    // first matching card is taken and the Deck is shuffled (Rule Book 3.2
    // mandatory post-search shuffle). Only when the Deck has no match is Hell
    // searched; if neither zone has the card the whole effect fails.
    const deckCandidate = player.deck.find(matches);
    if (deckCandidate) {
      const moved = moveCardBetweenZones(state, {
        instanceId: deckCandidate.instanceId, actorId: effect.playerId, destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(deckCandidate), effectMove: true
      });
      if (!moved.ok) return null;
      const owner = moved.state.players[getOriginalOwnerId(deckCandidate)];
      if (!owner) return null;
      const deck = [...owner.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:deck-or-hell:${deckCandidate.instanceId}`);
      for (let index = deck.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(random() * (index + 1));
        [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
      }
      const shuffled = { ...moved.state, players: { ...moved.state.players, [owner.id]: { ...owner, deck } } };
      return appendGameEvents(shuffled, [{ type: 'DECK_SHUFFLED', playerId: owner.id, cardCount: deck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:deck-or-hell-shuffle:${deckCandidate.instanceId}` }]);
    }
    const hellCandidate = player.hell.find(matches);
    if (!hellCandidate) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: hellCandidate.instanceId, actorId: effect.playerId, destination: 'hand',
      destinationPlayerId: getOriginalOwnerId(hellCandidate), effectMove: true
    });
    return moved.ok ? moved.state : null;
  },
  reset_both_hands_and_draw: ({ state, plan, effect }) => {
    if (effect.kind !== 'reset_both_hands_and_draw' || !Number.isInteger(effect.count) || effect.count < 0) return null;
    let next = state;
    for (const playerId of next.playerOrder) {
      const handCards = [...(next.players[playerId]?.hand ?? [])];
      for (const card of handCards) {
        const ownerId = getOriginalOwnerId(card);
        const moved = moveCardBetweenZones(next, {
          instanceId: card.instanceId, actorId: plan.actorId,
          destination: 'deck', destinationPlayerId: ownerId, effectMove: true, deckPosition: 'bottom'
        });
        if (!moved.ok) return null;
        next = moved.state;
        const owner = next.players[ownerId];
        next = {
          ...next,
          players: {
            ...next.players,
            [ownerId]: {
              ...owner,
              deck: owner.deck.map(item => item.instanceId === card.instanceId ? { ...item, isFaceUp: false } : item)
            }
          }
        };
      }
    }
    for (const playerId of next.playerOrder) {
      const player = next.players[playerId];
      if (!player) return null;
      const deck = [...player.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:reset-hands:${playerId}`);
      for (let index = deck.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(random() * (index + 1));
        [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
      }
      next = { ...next, players: { ...next.players, [playerId]: { ...player, deck } } };
      next = appendGameEvents(next, [{
        type: 'DECK_SHUFFLED', playerId, cardCount: deck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:reset-hands-shuffle:${playerId}`
      }]);
    }
    for (const playerId of next.playerOrder) {
      const player = next.players[playerId];
      if (!player) return null;
      const drawPool = player.deck.filter(card => card.card.type !== 'Life');
      const toDraw = drawPool.slice(0, effect.count);
      for (const card of toDraw) {
        const moved = moveCardBetweenZones(next, {
          instanceId: card.instanceId, actorId: plan.actorId,
          destination: 'hand', destinationPlayerId: playerId, effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
        const recipient = next.players[playerId];
        next = {
          ...next,
          players: {
            ...next.players,
            [playerId]: {
              ...recipient,
              hand: recipient.hand.map(item => item.instanceId === card.instanceId ? { ...item, isFaceUp: true } : item)
            }
          }
        };
      }
      if (drawPool.length < effect.count) {
        next = appendGameEvents(next, [{
          type: 'PLAYER_DECKED_OUT', playerId,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:reset-hands-deckout:${playerId}`
        }]);
      }
    }
    return next;
  },
  blank_avatar_abilities: ({ state, plan, effect }) => {
    if (effect.kind !== 'blank_avatar_abilities') return null;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan);
    if (effect.targetScope === 'ALL_FIELD') {
      const players = { ...state.players };
      for (const playerId of state.playerOrder) {
        const player = players[playerId];
        if (!player) continue;
        players[playerId] = {
          ...player,
          avatarZone: player.avatarZone.map(avatar => {
            if (isCardImmuneToSourceSymbol(avatar, sourceCardSymbol)) {
              return avatar;
            }
            if (
              plan.sourceCardType === 'Magic' &&
              (avatar.immuneToAllMagic ||
                (avatar.controllerId !== plan.actorId &&
                  avatar.immuneToOpponentMagicUntilTurnNumber !== undefined &&
                  avatar.immuneToOpponentMagicUntilTurnNumber >= state.turnNumber))
            ) {
              return avatar;
            }
            return {
              ...avatar,
              abilitiesBlankedUntilTurnNumber: state.turnNumber
            };
          })
        };
      }
      return recomputeContinuousEffects({ ...state, players });
    }
    if (!effect.targetId) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, sourceCardSymbol);
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const next = {
      ...state,
      players: {
        ...state.players,
        [found.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(avatar =>
            avatar.instanceId === effect.targetId
              ? { ...avatar, abilitiesBlankedUntilTurnNumber: state.turnNumber }
              : avatar
          )
        }
      }
    };
    return recomputeContinuousEffects(next);
  },
  hospital_recover_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'hospital_recover_from_hell') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (effect.instanceIds.length === 0) {
      const choice = beginHellChoice(state, {
        effectKind: 'recover_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: 1,
        cardType: 'Avatar',
        costAtMost: 3,
        destination: 'hand',
        hospitalRestrict: true
      });
      return choice.ok ? choice.state : null;
    }
    if (effect.instanceIds.length !== 1) return null;
    const target = player.hell.find(card => card.instanceId === effect.instanceIds[0]);
    if (!target || target.card.type !== 'Avatar' || (target.card.cost ?? 0) > 3) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: target.instanceId, actorId: plan.actorId,
      destination: 'hand', destinationPlayerId: getOriginalOwnerId(target), effectMove: true
    });
    if (!moved.ok) return null;
    const actor = moved.state.players[plan.actorId];
    if (!actor) return null;
    return {
      ...moved.state,
      players: {
        ...moved.state.players,
        [plan.actorId]: {
          ...actor,
          hospitalRestrictedCardNamesThisTurn: {
            ...(actor.hospitalRestrictedCardNamesThisTurn ?? {}),
            [normalizeCardNameText(target.card.name)]: moved.state.turnNumber
          }
        }
      }
    };
  },
  survival_book_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'survival_book_summon') return null;
    const actor = state.players[plan.actorId];
    if (!actor) return null;
    const source = actor.magicZone.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    if (source.placedOnMagicZoneTurn === undefined || state.turnNumber <= source.placedOnMagicZoneTurn) return null;
    const target = actor.hand.find(card => card.instanceId === effect.targetId);
    if (!target || target.card.type !== 'Avatar' || target.card.color !== 'ฟ้า') return null;
    if (validateAvatarSummonRules(state, plan.actorId, target) !== null) return null;
    if (validateAvatarZone({ avatarZone: [...actor.avatarZone, target] }) !== null) return null;
    const paymentIds = effect.paymentIds ?? [];
    const discountedCost = getEffectiveCost(state, plan.actorId, target, { magicZoneDiscount: 2 });
    const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, plan.actorId, actor.hand);
    const payment = validateGemPayment(actor.hand, target, paymentIds, discountedCost, { colorlessGemInstanceIds });
    if (!payment.valid) return null;
    const paidIds = payment.effectiveSelectedIds ?? paymentIds;
    const paidCards = actor.hand.filter(card => card.instanceId !== target.instanceId && paidIds.includes(card.instanceId));
    let next = state;
    const destroyedSource = moveCardBetweenZones(next, {
      instanceId: source.instanceId, actorId: plan.actorId,
      destination: 'hell', destinationPlayerId: getOriginalOwnerId(source), effectMove: true, playerMandated: true, cause: 'EFFECT'
    });
    if (!destroyedSource.ok) return null;
    next = destroyedSource.state;
    for (const paid of paidCards) {
      const movedPaid = moveCardBetweenZones(next, {
        instanceId: paid.instanceId, actorId: plan.actorId,
        destination: 'hell', destinationPlayerId: getOriginalOwnerId(paid), effectMove: true
      });
      if (!movedPaid.ok) return null;
      next = movedPaid.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: target.instanceId, actorId: plan.actorId,
      destination: 'avatarZone', destinationPlayerId: plan.actorId, effectMove: true, exactGemPaid: payment.exactGemPaid
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const avatarOnBoard = next.players[plan.actorId]?.avatarZone.find(card => card.instanceId === target.instanceId);
    if (avatarOnBoard) {
      next = applySummonCostHooks(next, plan.actorId, paidCards, avatarOnBoard).state;
    }
    return recomputeContinuousEffects(next);
  },
  apply_alien_restriction_emblem: ({ state, effect }) => {
    if (effect.kind !== 'apply_alien_restriction_emblem') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    return {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          summonRestriction: { color: 'ฟ้า', symbol: 'เอเลี่ยน' },
          costReductionRules: [
            ...(player.costReductionRules ?? []),
            { nameMatch: 'ตัวอะไรสักอย่าง', amount: 2, minCost: 2 }
          ]
        }
      }
    };
  },
  bt09_020_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_020_hand_summon') return null;
    const actor = state.players[plan.actorId];
    if (!actor) return null;
    const source = actor.hand.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source || source.card.type !== 'Avatar') return null;
    if (validateAvatarSummonRules(state, plan.actorId, source) !== null) return null;
    if (effect.sacrificeIds.length > 2 || new Set(effect.sacrificeIds).size !== effect.sacrificeIds.length) return null;
    const fieldPool = [...actor.avatarZone, ...actor.magicZone.filter(card => card.card.type === 'Avatar')];
    const sacrifices = effect.sacrificeIds.map(id => fieldPool.find(card => card.instanceId === id));
    if (sacrifices.some(card => !card || !(card.nameOverride ?? card.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18'))) return null;
    let next = state;
    for (const sac of sacrifices as CardInstance[]) {
      const movedSac = moveCardBetweenZones(next, {
        instanceId: sac.instanceId, actorId: plan.actorId,
        destination: 'hell', destinationPlayerId: getOriginalOwnerId(sac), effectMove: true, playerMandated: true
      });
      if (!movedSac.ok) return null;
      next = movedSac.state;
    }
    const postActor = next.players[plan.actorId];
    if (!postActor || validateAvatarZone({ avatarZone: [...postActor.avatarZone, source] }) !== null) return null;
    const summoned = moveCardBetweenZones(next, {
      instanceId: source.instanceId, actorId: plan.actorId,
      destination: 'avatarZone', destinationPlayerId: plan.actorId, effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const updatedActor = next.players[plan.actorId];
    if (!updatedActor) return null;
    next = {
      ...next,
      players: {
        ...next.players,
        [plan.actorId]: {
          ...updatedActor,
          avatarZone: updatedActor.avatarZone.map(item =>
            item.instanceId === source.instanceId
              ? { ...item, isFaceUp: true, isRested: false, basePowerMod: (item.basePowerMod ?? 0) + 3 * sacrifices.length }
              : item
          )
        }
      }
    };
    return recomputeContinuousEffects(next);
  },
  gal_capture_opponent_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'gal_capture_opponent_avatar') return null;
    const actor = state.players[plan.actorId];
    if (!actor) return null;
    const source = actor.avatarZone.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    const targetOwnerId = state.playerOrder.find(id => id !== plan.actorId &&
      state.players[id]?.avatarZone.some(card => card.instanceId === effect.targetId));
    if (!targetOwnerId) return null;
    const targetOwner = state.players[targetOwnerId];
    const target = targetOwner.avatarZone.find(card => card.instanceId === effect.targetId);
    if (!target) return null;
    if (calculateNetPower(target) >= calculateNetPower(source)) return null;
    if (target.controlChangeImmune || target.duoWithInstanceId ||
      targetOwner.avatarZone.some(item => item.duoWithInstanceId === target.instanceId)) return null;
    const targeting = preventTargeting(state, plan.actorId, target.instanceId);
    if (targeting.prevented) return targeting.state;

    // Rule Book 3.2 p.9: moving an Avatar to Magic Zone is relocation (not destruction) and drops attached Modifications to owners' Hell.
    const players = { ...state.players };
    const detached: CardInstance[] = [];
    const collect = (items: CardInstance[]) => {
      for (const item of items) {
        detached.push({ ...item, attachedInstances: [] });
        collect(item.attachedInstances);
      }
    };
    collect(target.attachedInstances);
    players[targetOwnerId] = {
      ...players[targetOwnerId],
      avatarZone: players[targetOwnerId].avatarZone.filter(card => card.instanceId !== target.instanceId)
    };
    for (const att of detached) {
      const attOwnerId = getOriginalOwnerId(att);
      if (!players[attOwnerId]) return null;
      players[attOwnerId] = { ...players[attOwnerId], hell: [...players[attOwnerId].hell, att] };
    }
    const relocatedTarget: CardInstance = {
      ...target,
      originalOwnerId: getOriginalOwnerId(target),
      controllerId: plan.actorId,
      isFaceUp: true,
      isRested: false,
      layerModifiers: [],
      abilitiesBlankedUntilTurnNumber: undefined,
      attachedInstances: [],
      nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18',
      symbolOverride: 'เอเลี่ยน'
    };
    players[plan.actorId] = {
      ...players[plan.actorId],
      magicZone: [...players[plan.actorId].magicZone, relocatedTarget]
    };
    const next = recomputeContinuousEffects({ ...state, players });
    if (validateGameState(next) !== null) return null;
    return appendGameEvents(next, [{
      type: 'CONTROL_CHANGED',
      instanceId: target.instanceId,
      ownerId: target.ownerId,
      originalOwnerId: getOriginalOwnerId(target),
      previousControllerId: target.controllerId,
      controllerId: plan.actorId,
      actorId: plan.actorId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:gal-capture:${target.instanceId}:${plan.actorId}`
    }]);
  },
  summon_servant_from_magic_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'summon_servant_from_magic_zone') return null;
    const actor = state.players[plan.actorId];
    if (!actor) return null;
    const servant = actor.magicZone.find(card => card.instanceId === effect.targetId && card.card.type === 'Avatar');
    if (!servant || !(servant.nameOverride ?? servant.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18')) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: servant.instanceId, actorId: plan.actorId,
      destination: 'avatarZone', destinationPlayerId: plan.actorId, effectMove: true
    });
    if (!moved.ok) return null;
    return {
      ...moved.state,
      pendingMagicZoneReturns: [
        ...(moved.state.pendingMagicZoneReturns ?? []).filter(entry => entry.instanceId !== servant.instanceId),
        { instanceId: servant.instanceId, playerId: plan.actorId, turnNumber: state.turnNumber }
      ]
    };
  },
  bt06_014_last_words_send_servant: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt06_014_last_words_send_servant') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const servants = player.magicZone.filter(card =>
      card.card.type === 'Avatar' && (card.nameOverride ?? card.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18')
    );
    if (servants.length === 0) return state;
    const chosen = effect.targetId
      ? servants.find(card => card.instanceId === effect.targetId)
      : servants[0];
    if (!chosen) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: chosen.instanceId, actorId: plan.actorId,
      destination: 'hell', destinationPlayerId: getOriginalOwnerId(chosen), effectMove: true, playerMandated: true, cause: 'EFFECT'
    });
    return moved.ok ? moved.state : null;
  },
  kd01_015_choice: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd01_015_choice') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const ownFaceUp = player.lifeDeck.filter(card => card.isFaceUp).length;
    const survivingOpponents = state.playerOrder
      .filter(id => id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id))
      .map(id => state.players[id])
      .filter(Boolean);
    const maxOppFaceUp = survivingOpponents.length > 0
      ? Math.max(...survivingOpponents.map(p => p.lifeDeck.filter(c => c.isFaceUp).length))
      : 0;
    const doBoth = survivingOpponents.length > 0 && ownFaceUp >= 4 && ownFaceUp > maxOppFaceUp;
    const hellMatches = player.hell.filter(isKd01015EligibleAvatar);
    const deckMatches = player.deck.filter(isKd01015EligibleAvatar);
    const sourceCard = plan.sourceInstanceId
      ? state.players[plan.actorId]?.magicZone.find(card => card.instanceId === plan.sourceInstanceId)
      : undefined;
    const cleanupMagicToHell = Boolean(sourceCard);

    const resolveMode1Immediate = (current: GameState): GameState | null => {
      const curPlayer = current.players[effect.playerId];
      const matches = curPlayer?.hell.filter(isKd01015EligibleAvatar) ?? [];
      if (matches.length === 0) return null;
      const chosen = effect.hellTargetId
        ? matches.find(c => c.instanceId === effect.hellTargetId)
        : matches[0];
      if (!chosen) return null;
      const moved = moveCardBetweenZones(current, {
        instanceId: chosen.instanceId, actorId: plan.actorId,
        destination: 'hand', destinationPlayerId: getOriginalOwnerId(chosen), effectMove: true
      });
      return moved.ok ? moved.state : null;
    };

    const option1Legal = effect.hellTargetId ? hellMatches.some(c => c.instanceId === effect.hellTargetId) : hellMatches.length > 0;
    const option2Legal = effect.deckTargetId ? deckMatches.some(c => c.instanceId === effect.deckTargetId) : deckMatches.length > 0;

    if (doBoth) {
      if (!option1Legal && !option2Legal) return null;
      let next = state;
      if (option1Legal) {
        if (!effect.hellTargetId && hellMatches.length > 1) {
          const expectedRevision = (state.stateRevision ?? 0) + 1;
          return {
            ...state,
            stateRevision: expectedRevision,
            pendingHellChoice: {
              effectKind: 'recover_from_hell',
              playerId: effect.playerId,
              actorId: plan.actorId,
              authorizedViewerId: plan.actorId,
              candidateInstanceIds: hellMatches.map(c => c.instanceId),
              minSelect: 1,
              maxSelect: 1,
              cardType: 'Avatar',
              costAtMost: 5,
              excludeOnlyOne: true,
              destination: 'hand',
              expectedRevision
            },
            pendingChoiceContinuation: {
              kind: 'KD01_015_STEP2',
              actorId: plan.actorId,
              playerId: effect.playerId,
              ...(effect.deckTargetId ? { deckTargetId: effect.deckTargetId } : {}),
              ...(plan.sourceInstanceId ? { sourceCardInstanceId: plan.sourceInstanceId } : {}),
              ...(cleanupMagicToHell ? { cleanupMagicToHell: true } : {})
            }
          };
        }
        const after1 = resolveMode1Immediate(next);
        if (!after1) return null;
        next = after1;
      }
      if (option2Legal) {
        const step2 = applyKd01015DeckStep(next, plan.actorId, effect.playerId, {
          deckTargetId: effect.deckTargetId,
          sourceCardInstanceId: plan.sourceInstanceId,
          cleanupMagicToHell
        });
        if (!step2.ok || !step2.matched) return null;
        next = step2.state;
      } else if (cleanupMagicToHell && plan.sourceInstanceId) {
        next = cleanupResolvingMagicToHell(next, plan.actorId, plan.sourceInstanceId);
      }
      return next;
    }

    if (effect.mode === 1) {
      if (!option1Legal) return null;
      if (!effect.hellTargetId && hellMatches.length > 1) {
        const expectedRevision = (state.stateRevision ?? 0) + 1;
        return {
          ...state,
          stateRevision: expectedRevision,
          pendingHellChoice: {
            effectKind: 'recover_from_hell',
            playerId: effect.playerId,
            actorId: plan.actorId,
            authorizedViewerId: plan.actorId,
            candidateInstanceIds: hellMatches.map(c => c.instanceId),
            minSelect: 1,
            maxSelect: 1,
            cardType: 'Avatar',
            costAtMost: 5,
            excludeOnlyOne: true,
            destination: 'hand',
            expectedRevision
          },
          ...(cleanupMagicToHell && plan.sourceInstanceId
            ? {
                pendingChoiceContinuation: {
                  kind: 'MAGIC_CLEANUP_TO_HELL',
                  actorId: plan.actorId,
                  sourceCardInstanceId: plan.sourceInstanceId
                }
              }
            : {})
        };
      }
      const after1 = resolveMode1Immediate(state);
      if (!after1) return null;
      return cleanupMagicToHell && plan.sourceInstanceId
        ? cleanupResolvingMagicToHell(after1, plan.actorId, plan.sourceInstanceId)
        : after1;
    }
    if (effect.mode === 2) {
      if (!option2Legal) return null;
      const step2 = applyKd01015DeckStep(state, plan.actorId, effect.playerId, {
        deckTargetId: effect.deckTargetId,
        sourceCardInstanceId: plan.sourceInstanceId,
        cleanupMagicToHell
      });
      return step2.ok && step2.matched ? step2.state : null;
    }

    if (!option1Legal && !option2Legal) return null;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'KD01_015',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        ...(plan.sourceInstanceId ? { sourceCardInstanceId: plan.sourceInstanceId } : {}),
        sourceCardName: sourceCard?.card.name ?? 'เลือกมันสำหรับพวก จน !!!',
        promptLabel: 'เลือกปฏิบัติ : เลือกความสามารถ 1 ข้อ',
        options: [
          {
            index: 1,
            label: '1) นำ Avatar Cost 5 หรือต่ำกว่า จาก นรก ฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด {only}',
            legal: option1Legal,
            ...(!option1Legal ? { unavailableReason: 'ไม่มี Avatar ที่ Cost ≤ 5 (ที่ไม่ใช่ {only}) ในนรก' } : {})
          },
          {
            index: 2,
            label: '2) นำ Avatar ที่มี Cost 5 หรือต่ำกว่า จาก Deck ฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด {only} แล้วสับ Deck',
            legal: option2Legal,
            ...(!option2Legal ? { unavailableReason: 'ไม่มี Avatar ที่ Cost ≤ 5 (ที่ไม่ใช่ {only}) ใน Deck' } : {})
          }
        ],
        expectedRevision,
        ...(cleanupMagicToHell ? { cleanupMagicToHell: true } : {}),
        ...(effect.hellTargetId ? { hellTargetId: effect.hellTargetId } : {}),
        ...(effect.deckTargetId ? { deckTargetId: effect.deckTargetId } : {})
      }
    };
  },
  kd04_020_battle_mod_recover: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_020_battle_mod_recover') return null;
    const battle = state.battleContext;
    if (!battle || battle.targetType !== 'AVATAR' || !battle.targetInstanceId) return null;
    const attacker = findAvatar(state, battle.attackerInstanceId)?.avatar;
    const defender = findAvatar(state, battle.targetInstanceId)?.avatar;
    if (!attacker || !defender) return null;
    const opposingAvatar = attacker.controllerId === effect.playerId
      ? defender
      : defender.controllerId === effect.playerId
        ? attacker
        : null;
    if (!opposingAvatar) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const modCards = player.hell.filter(card => card.card.type === 'Magic' && card.card.subtype === 'Modification');
    if (modCards.length === 0) return null;
    const battleTargetId = effect.battleTargetId ?? opposingAvatar.instanceId;
    if (battleTargetId !== opposingAvatar.instanceId) return null;
    const applyBattleDebuff = (base: GameState, sourceTag: string): GameState | null => {
      const targeting = preventTargeting(base, plan.actorId, battleTargetId);
      if (targeting.prevented) return targeting.state;
      const foundOpp = findAvatar(base, battleTargetId);
      if (!foundOpp) return null;
      const oppPlayer = base.players[foundOpp.playerId];
      return {
        ...base,
        players: {
          ...base.players,
          [foundOpp.playerId]: {
            ...oppPlayer,
            avatarZone: oppPlayer.avatarZone.map(avatar =>
              avatar.instanceId === battleTargetId
                ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    {
                      layer: 4 as const,
                      powerMod: -1,
                      sourceCardId: `kd04-020:${sourceTag}:${base.eventLog.length}`,
                      expiresAt: 'END_OF_BATTLE' as const
                    }
                  ]
                }
                : avatar
            )
          }
        }
      };
    };
    if (!effect.hellTargetId && modCards.length > 1) {
      const debuffed = applyBattleDebuff(state, 'choice');
      if (!debuffed) return null;
      const choice = beginHellChoice(debuffed, {
        effectKind: 'recover_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: 1,
        cardType: 'Magic',
        magicSubtype: 'Modification',
        destination: 'hand'
      });
      return choice.ok ? choice.state : null;
    }
    const chosenMod = effect.hellTargetId
      ? modCards.find(card => card.instanceId === effect.hellTargetId)
      : modCards[0];
    if (!chosenMod) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: chosenMod.instanceId, actorId: plan.actorId,
      destination: 'hand', destinationPlayerId: getOriginalOwnerId(chosenMod), effectMove: true
    });
    if (!moved.ok) return null;
    return applyBattleDebuff(moved.state, chosenMod.instanceId);
  },
  banish_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'banish_from_hell' || !Number.isInteger(effect.count) || effect.count < 1 ||
      (effect.instanceIds.length !== 0 && effect.instanceIds.length !== effect.count) ||
      new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (effect.instanceIds.length === 0) {
      const choice = beginHellChoice(state, {
        effectKind: 'banish_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: effect.count,
        cardType: effect.cardType ?? 'ANY',
        ...(effect.names ? { names: effect.names } : {}),
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...(effect.color ? { color: effect.color } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {}),
        destination: 'banish'
      });
      return choice.ok ? choice.state : null;
    }
    const cards = effect.instanceIds.map(id => player.hell.find(card => card.instanceId === id));
    if (cards.some(card => !card || card.card.type === 'Life')) return null;
    if (effect.cardType && effect.cardType !== 'ANY' && cards.some(card => card!.card.type !== effect.cardType)) return null;
    if (effect.magicSubtype && cards.some(card => card!.card.subtype !== effect.magicSubtype)) return null;
    if (effect.color && cards.some(card => card!.card.color !== effect.color)) return null;
    if (effect.symbol && cards.some(card => !(calculateEffectiveSymbol(card!) ?? card!.card.symbol ?? '').includes(effect.symbol!))) return null;
    if (effect.costAtLeast !== undefined && cards.some(card => (card!.card.cost ?? 0) < effect.costAtLeast!)) return null;
    if (effect.costAtMost !== undefined && cards.some(card => (card!.card.cost ?? 0) > effect.costAtMost!)) return null;
    if (effect.names?.length && cards.some(card => !effect.names!.some(ref => matchesExpectedName(card!.card.name, ref.value, ref.matching)))) return null;
    let next = state;
    for (const card of cards as CardInstance[]) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId,
        destination: 'darkDimension', destinationPlayerId: getOriginalOwnerId(card), effectMove: true, cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  },
  search_deck: ({ state, plan, effect }) => {
    if (effect.kind !== 'search_deck' || !Number.isInteger(effect.count) || effect.count < 1 ||
      (effect.instanceIds.length !== 0 && effect.instanceIds.length !== effect.count) ||
      new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    if (isDeckToHandLockedByEffect(state, effect.playerId, resolvePlanSourceType(state, plan))) return null;
    const owner = state.players[effect.playerId];
    if (!owner) return null;
    const matchesSearchCard = (card: CardInstance): boolean =>
      card.card.type !== 'Life' &&
      (!effect.cardType || card.card.type === effect.cardType) &&
      (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
      (!effect.color || card.card.color === effect.color) &&
      (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
      (!effect.name || matchesExpectedName(card.card.name, effect.name.value, effect.name.matching)) &&
      (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
      (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost);

    let selected: CardInstance[];
    if (effect.instanceIds.length === 0) {
      const matches = owner.deck.filter(matchesSearchCard);
      if (matches.length < effect.count) return null;
      if (matches.length > effect.count) {
        if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingEndPhaseDiscardPlayerId ||
          state.pendingExitPrevention || state.pendingDeckSearchVerification || state.reactionWindow) return null;
        const expectedRevision = (state.stateRevision ?? 0) + 1;
        return {
          ...state,
          stateRevision: expectedRevision,
          pendingDeckChoice: {
            kind: 'SEARCH',
            deckOwnerId: effect.playerId,
            actorId: plan.actorId,
            authorizedViewerId: plan.actorId,
            candidateInstanceIds: matches.map(card => card.instanceId),
            minSelect: effect.count,
            maxSelect: effect.count,
            destination: 'hand',
            unselectedDeckPosition: 'shuffle',
            expectedRevision
          }
        };
      }
      selected = matches;
    } else {
      const resolved = effect.instanceIds.map(id => owner.deck.find(card => card.instanceId === id));
      if (resolved.some(card => !card || !matchesSearchCard(card))) return null;
      selected = resolved as CardInstance[];
    }

    let next = state;
    const searchedEvents = [];
    for (const card of selected) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId,
        destination: 'hand', destinationPlayerId: getOriginalOwnerId(card), effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      searchedEvents.push({
        type: 'DECK_SEARCHED' as const,
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        destination: 'hand' as const,
        instanceId: card.instanceId,
        found: true,
        eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + searchedEvents.length}:search-deck:${card.instanceId}`
      });
    }
    const updatedOwner = next.players[effect.playerId];
    if (!updatedOwner) return null;
    const deck = [...updatedOwner.deck];
    const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:search-deck:${selected.map(c => c.instanceId).join(',')}`);
    for (let index = deck.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
    }
    next = { ...next, players: { ...next.players, [effect.playerId]: { ...updatedOwner, deck } } };
    return appendGameEvents(next, [
      ...searchedEvents,
      {
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: deck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:search-deck-shuffle:${selected.map(c => c.instanceId).join(',')}`
      }
    ]);
  },
  return_to_hand: ({ state, plan, effect }) => {
    if (effect.kind !== 'return_to_hand' || !effect.targetId) return null;
    let found: { card: CardInstance; onField: boolean } | undefined;
    for (const playerId of state.playerOrder) {
      const player = state.players[playerId];
      if (!player) continue;
      for (const zone of ['avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const) {
        const card = player[zone].find(item => item.instanceId === effect.targetId);
        if (card) {
          found = { card, onField: zone === 'avatarZone' || zone === 'constructZone' || zone === 'magicZone' };
          break;
        }
      }
      if (found) break;
    }
    if (!found && state.landMagicZone?.instanceId === effect.targetId) {
      found = { card: state.landMagicZone, onField: true };
    }
    if (!found || found.card.card.type === 'Life') return null;
    if (found.onField) {
      const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
      if (targeting.prevented) return targeting.state;
    }
    const isToken = found.card.card.type === 'Token';
    const destinationPlayerId = getOriginalOwnerId(found.card);
    const moved = moveCardBetweenZones(state, {
      instanceId: found.card.instanceId,
      actorId: plan.actorId,
      destination: isToken ? 'removedFromGame' : 'hand',
      ...(isToken ? {} : { destinationPlayerId }),
      effectMove: true
    });
    return moved.ok ? moved.state : null;
  },
  send_to_dark_dimension: ({ state, plan, effect }) => {
    if (effect.kind !== 'send_to_dark_dimension' || !effect.targetId) return null;
    let found: { card: CardInstance; onField: boolean } | undefined;
    for (const playerId of state.playerOrder) {
      const player = state.players[playerId];
      if (!player) continue;
      for (const zone of ['avatarZone', 'constructZone', 'magicZone', 'hell', 'hand'] as const) {
        const card = player[zone].find(item => item.instanceId === effect.targetId);
        if (card) {
          found = { card, onField: zone === 'avatarZone' || zone === 'constructZone' || zone === 'magicZone' };
          break;
        }
      }
      if (found) break;
    }
    if (!found && state.landMagicZone?.instanceId === effect.targetId) {
      found = { card: state.landMagicZone, onField: true };
    }
    if (!found || found.card.card.type === 'Life') return null;
    if (found.onField) {
      const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
      if (targeting.prevented) return targeting.state;
    }
    const isToken = found.card.card.type === 'Token';
    const destinationPlayerId = getOriginalOwnerId(found.card);
    const moved = moveCardBetweenZones(state, {
      instanceId: found.card.instanceId,
      actorId: plan.actorId,
      destination: isToken ? 'removedFromGame' : 'darkDimension',
      ...(isToken ? {} : { destinationPlayerId }),
      effectMove: true,
      cause: 'EFFECT'
    });
    return moved.ok ? moved.state : null;
  },
  create_token: ({ state, effect }) => {
    if (effect.kind !== 'create_token' || !Number.isInteger(effect.count) || effect.count < 1 || !effect.name.trim()) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const createdTokens: CardInstance[] = Array.from({ length: effect.count }, (_, index) => {
      const tokenId = `token:${state.id}:${state.turnNumber}:${state.eventLog.length}:${state.gameEvents?.length ?? 0}:${effect.playerId}:${index}`;
      return {
        instanceId: tokenId,
        ownerId: effect.playerId,
        originalOwnerId: effect.playerId,
        controllerId: effect.playerId,
        isFaceUp: true,
        isRested: effect.rested ?? false,
        attachedInstances: [],
        layerModifiers: [],
        card: {
          printId: 'TOKEN',
          name: effect.name.trim(),
          type: 'Token',
          subtype: null,
          soi: 1,
          cost: 0,
          gem: 0,
          power: effect.power ?? 0,
          color: effect.color ?? 'ไร้สี',
          ...(effect.symbol ? { symbol: effect.symbol } : {}),
          mainEffect: 'Token',
          rarity: 'TOKEN',
          isOnlyOne: false,
          isBias: false,
          isCollab: false,
          imageUrl: '/images/card-back.png'
        }
      };
    });
    const nextAvatarZone = [...player.avatarZone, ...createdTokens];
    if (validateAvatarZone({ avatarZone: nextAvatarZone }) !== null) return null;
    const next = recomputeContinuousEffects({
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: { ...player, avatarZone: nextAvatarZone }
      }
    });
    return appendGameEvents(next, createdTokens.map((token, index) => ({
      type: 'TOKEN_CREATED' as const,
      instanceId: token.instanceId,
      playerId: effect.playerId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:create-token:${token.instanceId}:${index}`
    })));
  },
  if_condition: ({ state, plan, effect }, handlers?: Partial<Record<EffectDefinition['kind'], EffectHandler>>) => {
    if (effect.kind !== 'if_condition') return null;
    const passed = effect.conditions.every(condition => evaluateEffectCondition(state, condition));
    const branch = passed ? effect.thenEffects : (effect.elseEffects ?? []);
    let next = state;
    for (const subEffect of branch) {
      const handler = handlers?.[subEffect.kind] ?? defaultHandlers[subEffect.kind];
      if (!handler) return null;
      const updated = handler({ state: next, plan, effect: subEffect });
      if (!updated || typeof updated !== 'object' || !updated.players) return null;
      next = updated;
    }
    return next;
  },
  bt09_061_watch_battle_win: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_061_watch_battle_win') return null;
    const battle = state.battleContext;
    if (!battle) return null;
    if (effect.targetId !== battle.attackerInstanceId && effect.targetId !== battle.targetInstanceId) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId !== plan.actorId) return null;
    const combatPower = effect.targetId === battle.attackerInstanceId
      ? Math.max(0, found.avatar.layerModifiers.filter(m => m.layer === 4).reduce((p, m) => m.powerSet ?? p + m.powerMod, battle.snapshotPower))
      : calculateNetPower(found.avatar);
    if (combatPower < 8) return null;
    const opposingId = effect.targetId === battle.attackerInstanceId
      ? (battle.targetPlayerId ?? (battle.targetInstanceId ? findAvatar(state, battle.targetInstanceId)?.playerId : undefined))
      : findAvatar(state, battle.attackerInstanceId)?.playerId;
    if (opposingId !== undefined && (opposingId === plan.actorId || !state.players[opposingId])) return null;
    if (opposingId === undefined && battle.targetType !== 'PENDING') return null;
    return {
      ...state,
      battleContext: {
        ...battle,
        battleWinLifeFlipWatchers: [
          ...(battle.battleWinLifeFlipWatchers ?? []),
          { controllerId: plan.actorId, watchedAvatarId: effect.targetId, targetPlayerId: opposingId ?? '' }
        ]
      }
    };
  },
  prevent_avatar_destruction: ({ state, plan, effect }) => {
    if (effect.kind !== 'prevent_avatar_destruction') return null;
    const targetId = effect.targetId || state.reactionWindow?.trigger.targetInstanceId || state.battleContext?.targetInstanceId || '';
    if (!targetId) return null;
    const found = findAvatar(state, targetId);
    if (!found) return null;
    const shieldId = `${plan.sourceInstanceId ?? 'bt01-040'}:prevent-destruction:${state.gameEvents?.length ?? 0}`;
    return {
      ...state,
      players: {
        ...state.players,
        [found.playerId]: {
          ...state.players[found.playerId],
          avatarZone: state.players[found.playerId].avatarZone.map(avatar => avatar.instanceId === targetId
            ? {
                ...avatar,
                preventionShields: [
                  ...(avatar.preventionShields ?? []),
                  { id: shieldId, kind: 'DESTRUCTION', mode: 'AUTOMATIC', usesRemaining: 1, expiresAt: 'END_OF_TURN' }
                ]
              }
            : avatar)
        }
      }
    };
  },
  equip_from_hell_to_self: ({ state, plan, effect }) => {
    if (effect.kind !== 'equip_from_hell_to_self') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const host = player.avatarZone.find(avatar => avatar.instanceId === effect.hostId);
    if (!host) return null;
    const candidates = player.hell.filter(card =>
      (!effect.cardType || card.card.type === effect.cardType) &&
      cardMatchesName(card, effect.nameIncludes, false) &&
      (!effect.excludeExactName || card.card.name !== effect.excludeExactName)
    );
    if (candidates.length === 0) {
      // Activated ability (BT11-002 with excludeExactName) requires a legal target; Juti on empty Hell is a no-op.
      return effect.excludeExactName ? null : state;
    }
    if (!effect.hellTargetId && candidates.length > 1) {
      const choice = beginHellChoice(state, {
        effectKind: 'equip_from_hell_to_self',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: 1,
        cardType: effect.cardType ?? 'ANY',
        names: [{ value: effect.nameIncludes, matching: 'DELIMITED_WORD_SEQUENCE' }],
        ...(effect.excludeExactName ? { excludeExactName: effect.excludeExactName } : {}),
        destination: 'attach_to_avatar',
        attachHostInstanceId: host.instanceId
      });
      return choice.ok ? choice.state : null;
    }
    const chosen = effect.hellTargetId
      ? candidates.find(card => card.instanceId === effect.hellTargetId)
      : candidates[0];
    if (!chosen) return null;
    const attachedCard: CardInstance = {
      ...chosen,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const nextState: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          hell: player.hell.filter(card => card.instanceId !== chosen.instanceId),
          avatarZone: player.avatarZone.map(avatar => avatar.instanceId === host.instanceId
            ? { ...avatar, attachedInstances: [...avatar.attachedInstances, attachedCard] }
            : avatar)
        }
      }
    };
    return recomputeContinuousEffects(nextState);
  },
  modify_power_if_battling_color: ({ state, effect }) => {
    if (effect.kind !== 'modify_power_if_battling_color') return null;
    const battle = state.battleContext;
    if (!battle || battle.targetType !== 'AVATAR' || !battle.targetInstanceId) return state;
    const opponentId = battle.attackerInstanceId === effect.sourceInstanceId
      ? battle.targetInstanceId
      : battle.targetInstanceId === effect.sourceInstanceId
        ? battle.attackerInstanceId
        : undefined;
    if (!opponentId) return state;
    const opponent = findAvatar(state, opponentId);
    const source = findAvatar(state, effect.sourceInstanceId);
    if (!opponent || !source) return state;
    if (calculateEffectiveColor(opponent.avatar) !== effect.color) return state;
    if (source.avatar.layerModifiers.some(mod => mod.sourceCardId.startsWith(`bt08-010:${source.avatar.instanceId}:`))) {
      return state;
    }
    const modId = `bt08-010:${source.avatar.instanceId}:battle-color:${state.gameEvents?.length ?? 0}`;
    return {
      ...state,
      players: {
        ...state.players,
        [source.playerId]: {
          ...state.players[source.playerId],
          avatarZone: state.players[source.playerId].avatarZone.map(avatar => avatar.instanceId === source.avatar.instanceId
            ? {
                ...avatar,
                layerModifiers: [
                  ...avatar.layerModifiers,
                  { layer: 4, powerMod: effect.amount, sourceCardId: modId, expiresAt: effect.expiresAt }
                ]
              }
            : avatar)
        }
      }
    };
  },
  bt09_026_black_cat_ability: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_026_black_cat_ability') return null;
    const player = state.players[effect.playerId];
    const source = player?.avatarZone.find(avatar => avatar.instanceId === effect.sourceInstanceId);
    if (!player || !source) return null;
    const opponentId = effect.opponentPlayerId ?? state.playerOrder.find(id =>
      id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    if (!opponentId || opponentId === effect.playerId) return null;
    const opponent = state.players[opponentId];
    if (!opponent) return null;
    const replacedByPochi = Boolean(source.summonedByCardName?.includes('พี่โปจิ เจ้าลัทธิแห่หัว'));
    if (replacedByPochi) {
      const bottomCard = opponent.hell[0];
      if (!bottomCard) return null;
      return {
        ...state,
        players: {
          ...state.players,
          [opponentId]: {
            ...opponent,
            hell: opponent.hell.slice(1),
            darkDimension: [...opponent.darkDimension, { ...bottomCard, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
          }
        }
      };
    }
    const topDeckCard = opponent.deck[0];
    if (!topDeckCard) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: topDeckCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(topDeckCard),
      effectMove: true
    });
    return moved.ok ? moved.state : null;
  },
  bt11_003_negate_opponent_ability: ({ state, effect }) => {
    if (effect.kind !== 'bt11_003_negate_opponent_ability') return null;
    const player = state.players[effect.playerId];
    const source = player?.avatarZone.find(avatar => avatar.instanceId === effect.sourceInstanceId);
    if (!player || !source) return null;
    const allAllowedNames = player.avatarZone.every(avatar =>
      cardMatchesName(avatar, 'อัศวินตลิ่งชัน') ||
      cardMatchesName(avatar, 'เซอร์นัท') ||
      cardMatchesName(avatar, 'ไอ้นัท')
    );
    if (!allAllowedNames) return null;
    if (source.attachedInstances.length < 2) return null;
    const toExile = effect.exileAttachedIds?.length === 2
      ? effect.exileAttachedIds
          .map(id => source.attachedInstances.find(attached => attached.instanceId === id))
          .filter((item): item is CardInstance => Boolean(item))
      : source.attachedInstances.slice(0, 2);
    if (toExile.length !== 2) return null;
    const exileIds = new Set(toExile.map(item => item.instanceId));
    const players = { ...state.players };
    players[effect.playerId] = {
      ...player,
      avatarZone: player.avatarZone.map(avatar => avatar.instanceId === source.instanceId
        ? { ...avatar, attachedInstances: avatar.attachedInstances.filter(item => !exileIds.has(item.instanceId)) }
        : avatar)
    };
    for (const exiled of toExile) {
      const ownerId = getOriginalOwnerId(exiled);
      const owner = players[ownerId];
      if (!owner) continue;
      players[ownerId] = {
        ...owner,
        darkDimension: [...owner.darkDimension, { ...exiled, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
      };
    }
    let nextWindow = state.reactionWindow;
    const cancelEvents: import('./gameEvents').GameEvent[] = [];
    const sendCancelledMagicToHell = (magicCard: CardInstance, controllerId: string) => {
      const controller = players[controllerId];
      if (controller) {
        players[controllerId] = {
          ...controller,
          magicZone: controller.magicZone.filter(c => c.instanceId !== magicCard.instanceId)
        };
      }
      const ownerId = getOriginalOwnerId(magicCard);
      const owner = players[ownerId];
      if (owner && !owner.hell.some(c => c.instanceId === magicCard.instanceId)) {
        players[ownerId] = {
          ...owner,
          hell: [...owner.hell, { ...magicCard, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
        };
      }
    };
    if (nextWindow) {
      const chain = [...(nextWindow.chain ?? [])];
      let cancelledEntry = false;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const entry = chain[i];
        if (entry.entryType === 'REACT_MAGIC') {
          if (entry.playerId !== effect.playerId) {
            chain.splice(i, 1);
            sendCancelledMagicToHell(entry.sourceCard, entry.playerId);
            cancelEvents.push({
              type: 'ACTION_CANCELLED',
              actorId: effect.playerId,
              targetInstanceId: entry.sourceCard.instanceId,
              targetKind: 'CHAIN_ENTRY',
              eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-003-cancel:${entry.sourceCard.instanceId}`
            });
            cancelledEntry = true;
            break;
          }
        } else if (!entry.cancelled && entry.controllerId !== effect.playerId) {
          chain[i] = { ...entry, cancelled: true };
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: entry.sourceCardId,
            targetKind: 'CHAIN_ENTRY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-003-cancel:${entry.sourceCardId}`
          });
          cancelledEntry = true;
          break;
        }
      }
      if (cancelledEntry) {
        nextWindow = { ...nextWindow, chain };
      } else if (nextWindow.pendingReaction && nextWindow.pendingReaction.playerId !== effect.playerId) {
        sendCancelledMagicToHell(nextWindow.pendingReaction.sourceCard, nextWindow.pendingReaction.playerId);
        cancelEvents.push({
          type: 'ACTION_CANCELLED',
          actorId: effect.playerId,
          targetInstanceId: nextWindow.pendingReaction.sourceCard.instanceId,
          targetKind: 'MAGIC_PLAY',
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-003-cancel:${nextWindow.pendingReaction.sourceCard.instanceId}`
        });
        nextWindow = { ...nextWindow, pendingReaction: undefined, pendingAction: undefined };
      } else if (nextWindow.pendingAction && nextWindow.pendingAction.actorId !== effect.playerId) {
        const pa = nextWindow.pendingAction;
        if (pa.type === 'RESOLVE_MAGIC') {
          sendCancelledMagicToHell(pa.sourceCard, pa.actorId);
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'MAGIC_PLAY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-003-cancel:${pa.sourceCard.instanceId}`
          });
        } else if ('sourceCard' in pa && pa.sourceCard) {
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'ABILITY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-003-cancel:${pa.sourceCard.instanceId}`
          });
        }
        nextWindow = { ...nextWindow, pendingAction: undefined };
      }
      if (
        nextWindow &&
        (nextWindow.chain?.length ?? 0) === 0 &&
        !nextWindow.pendingAction &&
        !nextWindow.pendingReaction
      ) {
        nextWindow = undefined;
      }
    }
    const updated = recomputeContinuousEffects({ ...state, players, reactionWindow: nextWindow });
    return cancelEvents.length ? appendGameEvents(updated, cancelEvents) : updated;
  },
  modify_power_per_named_avatar: ({ state, effect }) => {
    if (effect.kind !== 'modify_power_per_named_avatar') return null;
    const player = state.players[effect.playerId];
    const target = findAvatar(state, effect.targetId);
    if (!player || !target) return null;
    const fieldAvatars = [
      ...player.avatarZone,
      ...player.magicZone.filter(card => card.card.type === 'Avatar')
    ];
    const count = fieldAvatars.filter(avatar => effect.names.some(name => cardMatchesName(avatar, name, false))).length;
    if (count <= 0) return state;
    const modId = `${effect.targetId}:per-named:${state.gameEvents?.length ?? 0}`;
    return {
      ...state,
      players: {
        ...state.players,
        [target.playerId]: {
          ...state.players[target.playerId],
          avatarZone: state.players[target.playerId].avatarZone.map(avatar => avatar.instanceId === target.avatar.instanceId
            ? {
                ...avatar,
                layerModifiers: [
                  ...avatar.layerModifiers,
                  { layer: 4, powerMod: count * effect.amountPerCard, sourceCardId: modId, expiresAt: effect.expiresAt }
                ]
              }
            : avatar)
        }
      }
    };
  },
  equip_self_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'equip_self_from_hell') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (player.usedMagicTypesThisTurn.has('Modification')) return null;
    const millCount = effect.millCount ?? 0;
    if (millCount > 0 && player.deck.length < millCount) return null;
    const source = player.hell.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    const hosts = player.avatarZone.filter(avatar => {
      const nameMatches = effect.targetNames.some(name =>
        effect.exactTargetName
          ? (avatar.nameOverride ?? avatar.card.name).trim() === name.trim()
          : cardMatchesName(avatar, name, false)
      );
      return nameMatches && checkModificationEquip(source.card, avatar.card, avatar, effect.playerId).legal;
    });
    const host = effect.hostTargetId
      ? hosts.find(avatar => avatar.instanceId === effect.hostTargetId)
      : hosts[0];
    if (!host) return null;

    let next = state;
    if (millCount > 0) {
      const milled = executeMillWithHooks(next, {
        actorId: plan.actorId,
        targetPlayerId: effect.playerId,
        count: millCount,
        sourceCardName: source.card.name,
        sourceCardType: source.card.type
      });
      if (!milled) return null;
      next = milled;
    }

    const postMillPlayer = next.players[effect.playerId];
    if (!postMillPlayer) return null;
    const liveSource = postMillPlayer.hell.find(card => card.instanceId === source.instanceId);
    const liveHost = postMillPlayer.avatarZone.find(avatar => avatar.instanceId === host.instanceId);
    if (!liveSource || !liveHost) return null;

    const usedTypes = new Set(postMillPlayer.usedMagicTypesThisTurn);
    usedTypes.add('Modification');
    const attachedCard: CardInstance = {
      ...liveSource,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    return recomputeContinuousEffects({
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postMillPlayer,
          usedMagicTypesThisTurn: usedTypes,
          hell: postMillPlayer.hell.filter(card => card.instanceId !== liveSource.instanceId),
          avatarZone: postMillPlayer.avatarZone.map(avatar => avatar.instanceId === liveHost.instanceId
            ? { ...avatar, attachedInstances: [...avatar.attachedInstances, attachedCard] }
            : avatar)
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${liveSource.card.name}: ${millCount > 0 ? `ธรณีสูบ ${millCount} ใบ และ` : ''}สวมใส่จากนรกให้ "${liveHost.card.name}" (นับเป็นการใช้ Modification Magic)`,
          actorId: plan.actorId
        }
      ]
    });
  },
  change_battle_opponent_color: ({ state, effect }) => {
    if (effect.kind !== 'change_battle_opponent_color') return null;
    const battle = state.battleContext;
    if (!battle || battle.targetType !== 'AVATAR' || !battle.targetInstanceId) return state;
    const opponentId = battle.attackerInstanceId === effect.sourceInstanceId
      ? battle.targetInstanceId
      : battle.targetInstanceId === effect.sourceInstanceId
        ? battle.attackerInstanceId
        : undefined;
    if (!opponentId) return state;
    const opponent = findAvatar(state, opponentId);
    if (!opponent) return state;
    if (opponent.avatar.layerModifiers.some(mod => mod.sourceCardId.startsWith(`bt11-019:${effect.sourceInstanceId}:`))) {
      return state;
    }
    const modId = `bt11-019:${effect.sourceInstanceId}:color-mod:${state.gameEvents?.length ?? 0}`;
    return {
      ...state,
      players: {
        ...state.players,
        [opponent.playerId]: {
          ...state.players[opponent.playerId],
          avatarZone: state.players[opponent.playerId].avatarZone.map(avatar => avatar.instanceId === opponent.avatar.instanceId
            ? {
                ...avatar,
                layerModifiers: [
                  ...avatar.layerModifiers,
                  { layer: 4, powerMod: 0, colorMod: effect.color, sourceCardId: modId, expiresAt: effect.expiresAt }
                ]
              }
            : avatar)
        }
      }
    };
  },
  bt11_024_penguin_hut_end_turn: ({ state, effect }) => {
    if (effect.kind !== 'bt11_024_penguin_hut_end_turn') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const isCritical = isPlayerInCriticalState(player);
    if (!isCritical) return null;
    if (hasUsedOncePerGame(state, effect.playerId, 'BT11-024')) return null;
    const source = player.hand.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    // Strictly requires an attack targeting this defender's LIFE Card Zone (never an Avatar/Construct attack).
    const lifeAttacked =
      (state.battleContext?.targetType === 'LIFE' && state.battleContext.targetPlayerId === effect.playerId) ||
      (state.reactionWindow?.trigger.type === 'LIFE_ATTACK' &&
        state.reactionWindow.trigger.actorId !== effect.playerId &&
        (!state.battleContext ||
          (state.battleContext.targetType === 'LIFE' &&
            (!state.battleContext.targetPlayerId || state.battleContext.targetPlayerId === effect.playerId))));
    if (!lifeAttacked) return null;

    // Exile BT11-024 from hand, cancel the attack, record 1/game usage, and immediately end the opponent's turn.
    const nextIndex = (() => {
      const eliminated = new Set(state.eliminatedPlayerIds ?? []);
      for (let offset = 1; offset <= state.playerOrder.length; offset += 1) {
        const idx = (state.currentTurnPlayerIndex + offset) % state.playerOrder.length;
        if (!eliminated.has(state.playerOrder[idx])) return idx;
      }
      return (state.currentTurnPlayerIndex + 1) % state.playerOrder.length;
    })();
    const clearEndModifiers = (card: CardInstance): CardInstance => ({
      ...card,
      layerModifiers: card.layerModifiers.filter(
        mod => mod.expiresAt !== 'END_OF_BATTLE' && mod.expiresAt !== 'END_OF_BATTLE_PHASE' && mod.expiresAt !== 'END_OF_TURN'
      ),
      grantedBattleKillLifeDamageUntilTurnNumber:
        card.grantedBattleKillLifeDamageUntilTurnNumber !== undefined && card.grantedBattleKillLifeDamageUntilTurnNumber <= state.turnNumber
          ? undefined
          : card.grantedBattleKillLifeDamageUntilTurnNumber,
      grantedBattleAllOpponentAvatarsUntilTurnNumber:
        card.grantedBattleAllOpponentAvatarsUntilTurnNumber !== undefined && card.grantedBattleAllOpponentAvatarsUntilTurnNumber <= state.turnNumber
          ? undefined
          : card.grantedBattleAllOpponentAvatarsUntilTurnNumber,
      attachedInstances: card.attachedInstances.map(clearEndModifiers)
    });
    const players = Object.fromEntries(Object.entries(state.players).map(([pid, p]) => {
      const basePlayer = pid === effect.playerId
        ? {
            ...p,
            hand: p.hand.filter(card => card.instanceId !== source.instanceId),
            darkDimension: [...p.darkDimension, { ...source, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
          }
        : p;
      return [pid, {
        ...basePlayer,
        usedMagicTypesThisTurn: new Set<NonNullable<Card['subtype']>>(),
        summonedAvatarNamesThisTurn: [],
        avatarZone: basePlayer.avatarZone.map(clearEndModifiers),
        constructZone: basePlayer.constructZone.map(clearEndModifiers),
        magicZone: basePlayer.magicZone.map(clearEndModifiers)
      }];
    }));
    return recomputeContinuousEffects({
      ...state,
      players,
      usedOncePerGameCards: recordOncePerGameUsage(state, effect.playerId, 'BT11-024'),
      battleContext: undefined,
      reactionWindow: undefined,
      currentTurnPlayerIndex: nextIndex,
      currentPhase: 'DRAW',
      turnNumber: state.turnNumber + 1,
      stateRevision: (state.stateRevision ?? 0) + 1,
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'ABILITY',
          actorId: effect.playerId,
          description: `${player.name} พูดว่า "ขอเทิร์นนึง" และเนรเทศ ${source.card.name}: ยกเลิกการโจมตีและจบเทิร์นฝ่ายตรงข้ามทันที`
        }
      ]
    });
  },
  bt11_057_shining_world: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_057_shining_world') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const selected = player.avatarZone.find(avatar =>
      avatar.instanceId === effect.selectedAvatarId &&
      (cardMatchesName(avatar, 'ไอ้นัท') || cardMatchesName(avatar, 'เซอร์นัท'))
    );
    if (!selected) return null;
    if (getRemainingAvatarSlots(player) <= 0) return null;
    const maxCost = calculateEffectiveCost(selected);
    const hellCandidates = player.hell.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'อัศวินตลิ่งชัน') &&
      (card.card.cost ?? 0) <= maxCost &&
      !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '')
    );
    if (hellCandidates.length === 0) return null;
    if (!effect.hellSummonId && hellCandidates.length > 1) {
      const expectedRevision = (state.stateRevision ?? 0) + 1;
      return {
        ...state,
        stateRevision: expectedRevision,
        pendingHellChoice: {
          effectKind: 'summon_from_hell',
          playerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: plan.actorId,
          candidateInstanceIds: hellCandidates.map(card => card.instanceId),
          minSelect: 1,
          maxSelect: 1,
          cardType: 'Avatar',
          names: [{ value: 'อัศวินตลิ่งชัน', matching: 'DELIMITED_WORD_SEQUENCE' }],
          costAtMost: maxCost,
          destination: 'avatarZone',
          expectedRevision
        },
        pendingChoiceContinuation: {
          kind: 'BT11_057_POST_SUMMON',
          actorId: plan.actorId,
          playerId: effect.playerId,
          ...(plan.sourceInstanceId ? { sourceCardInstanceId: plan.sourceInstanceId } : {})
        }
      };
    }
    const chosen = effect.hellSummonId
      ? hellCandidates.find(card => card.instanceId === effect.hellSummonId)
      : hellCandidates[0];
    if (!chosen) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: chosen.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return null;
    let next = moved.state;
    const afterSummon = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...afterSummon,
          avatarZone: afterSummon.avatarZone.map(item => item.instanceId === chosen.instanceId
            ? { ...item, isFaceUp: true, isRested: false, layerModifiers: [] }
            : item)
        }
      }
    };
    const pAfter = next.players[effect.playerId];
    const allOwnFieldCards = [
      ...pAfter.avatarZone,
      ...pAfter.constructZone,
      ...pAfter.magicZone
    ].flatMap(function collect(c: CardInstance): CardInstance[] {
      return [c, ...c.attachedInstances.flatMap(collect)];
    });
    const hasChachaOrMimmi = allOwnFieldCards.some(card =>
      cardMatchesName(card, 'ชาช่า') || cardMatchesName(card, 'มีมมิ'));
    if (hasChachaOrMimmi && pAfter.deck.length > 0) {
      const drawn = pAfter.deck[0];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...pAfter,
            deck: pAfter.deck.slice(1),
            hand: [...pAfter.hand, { ...drawn, isFaceUp: true, isRested: false }]
          }
        }
      };
    }
    return recomputeContinuousEffects(next);
  },
  bt11_064_evolve_sir_nat: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_064_evolve_sir_nat') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const host = player.avatarZone.find(avatar =>
      avatar.instanceId === effect.hostInstanceId &&
      cardMatchesName(avatar, 'ไอ้นัท') &&
      avatar.attachedInstances.some(att => att.card.printId === 'BT11-064' || att.card.name === 'ดาบแห่งแสงอรุณ & นัทคาลิเบอร์')
    );
    if (!host) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const sirNatCandidates = player.deck.filter(card =>
      card.card.type === 'Avatar' && cardMatchesName(card, 'เซอร์นัท'));
    if (sirNatCandidates.length === 0) return null;

    // 1) Sacrifice host Avatar (and send its attached cards to owners' Hell) + discard 1 hand card
    const players = { ...state.players };
    const detached: CardInstance[] = [];
    const collectAttached = (items: CardInstance[]) => {
      for (const item of items) {
        detached.push({ ...item, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] });
        collectAttached(item.attachedInstances);
      }
    };
    collectAttached(host.attachedInstances);
    players[effect.playerId] = {
      ...player,
      avatarZone: player.avatarZone.filter(avatar => avatar.instanceId !== host.instanceId),
      hand: player.hand.filter(card => card.instanceId !== discardCard.instanceId)
    };
    const hostOwnerId = getOriginalOwnerId(host);
    players[hostOwnerId] = {
      ...players[hostOwnerId],
      hell: [...players[hostOwnerId].hell, { ...host, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
    };
    for (const att of detached) {
      const ownerId = getOriginalOwnerId(att);
      players[ownerId] = { ...players[ownerId], hell: [...players[ownerId].hell, att] };
    }
    const discardOwnerId = getOriginalOwnerId(discardCard);
    players[discardOwnerId] = {
      ...players[discardOwnerId],
      hell: [...players[discardOwnerId].hell, { ...discardCard, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
    };

    // If multiple distinct "เซอร์นัท" choices exist in Deck and caller didn't pre-select one,
    // open an authorized private Deck search modal so the player chooses which "เซอร์นัท" to summon with จุติ.
    if (!effect.deckTargetId && sirNatCandidates.length > 1) {
      const expectedRevision = (state.stateRevision ?? 0) + 1;
      return recomputeContinuousEffects({
        ...state,
        players,
        stateRevision: expectedRevision,
        pendingDeckChoice: {
          kind: 'SEARCH',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: plan.actorId,
          candidateInstanceIds: sirNatCandidates.map(card => card.instanceId),
          minSelect: 1,
          maxSelect: 1,
          destination: 'avatarZone',
          summonWithJuti: true,
          unselectedDeckPosition: 'shuffle',
          expectedRevision
        }
      });
    }

    const chosenSirNat = effect.deckTargetId
      ? sirNatCandidates.find(card => card.instanceId === effect.deckTargetId)
      : sirNatCandidates[0];
    if (!chosenSirNat) return null;

    // 2) Summon "เซอร์นัท" with จุติ from Deck onto Avatar Zone, then shuffle Deck
    const summonedSirNat: CardInstance = {
      ...chosenSirNat,
      controllerId: effect.playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const remainingDeck = players[effect.playerId].deck.filter(card => card.instanceId !== chosenSirNat.instanceId);
    for (let i = remainingDeck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [remainingDeck[i], remainingDeck[j]] = [remainingDeck[j], remainingDeck[i]];
    }
    players[effect.playerId] = {
      ...players[effect.playerId],
      deck: remainingDeck,
      avatarZone: [...players[effect.playerId].avatarZone, summonedSirNat]
    };
    const withEvent = appendGameEvents({ ...state, players }, [{
      type: 'AVATAR_SUMMONED',
      instanceId: summonedSirNat.instanceId,
      playerId: effect.playerId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt11-064-juti:${summonedSirNat.instanceId}`
    }]);
    return recomputeContinuousEffects(withEvent);
  },
  cc02_011_tutankhamun_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc02_011_tutankhamun_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const freeSlots = getRemainingAvatarSlots(player);
    if (freeSlots === 0) return state;

    const allSummonable = state.playerOrder.flatMap(pid =>
      (state.players[pid]?.hell ?? [])
        .filter(card => card.card.type === 'Avatar' && !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? ''))
        .map(card => ({ hellOwnerId: pid, card }))
    );
    if (allSummonable.length === 0) return state;

    const opt1Candidates = allSummonable.filter(entry => !entry.card.card.isOnlyOne && (entry.card.card.cost ?? 0) <= 8);
    const opt2Candidates = allSummonable;
    const inferredMode: 1 | 2 | undefined = effect.mode ?? (effect.targetIds?.length
      ? (effect.targetIds.length > 1 ? 1 : (() => {
          const entry = allSummonable.find(e => e.card.instanceId === effect.targetIds![0]);
          return entry && !entry.card.card.isOnlyOne && (entry.card.card.cost ?? 0) <= 8 ? 1 : 2;
        })())
      : undefined);

    if (!inferredMode && opt1Candidates.length > 0 && opt2Candidates.length > 0) {
      const expectedRevision = (state.stateRevision ?? 0) + 1;
      return {
        ...state,
        stateRevision: expectedRevision,
        pendingModalChoice: {
          kind: 'CC02_011',
          playerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: plan.actorId,
          ...(plan.sourceInstanceId ? { sourceCardInstanceId: plan.sourceInstanceId } : {}),
          sourceCardName: 'ตุตันคาเมน ฟาโรห์ทองคำ',
          promptLabel: 'จุติ : เลือกปฏิบัติ',
          options: [
            {
              index: 1,
              label: '1) อัญเชิญ จุติ Avatar ที่ไม่ใช่ {only} Cost รวมไม่เกิน 8 จากนรกใครก็ได้',
              legal: true
            },
            {
              index: 2,
              label: '2) อัญเชิญ จุติ Avatar 1 ใบ จากนรกใครก็ได้',
              legal: true
            }
          ],
          expectedRevision
        }
      };
    }

    const mode: 1 | 2 = inferredMode ?? (opt1Candidates.length > 0 ? 1 : 2);
    let chosen: Array<{ hellOwnerId: string; card: CardInstance }> = [];
    if (mode === 1) {
      if (effect.targetIds?.length) {
        const picked = effect.targetIds
          .map(id => allSummonable.find(entry => entry.card.instanceId === id))
          .filter((entry): entry is { hellOwnerId: string; card: CardInstance } => Boolean(entry));
        if (picked.length !== effect.targetIds.length || picked.length > freeSlots) return null;
        if (picked.some(entry => entry.card.card.isOnlyOne)) return null;
        const totalCost = picked.reduce((sum, entry) => sum + (entry.card.card.cost ?? 0), 0);
        if (totalCost > 8) return null;
        chosen = picked;
      } else {
        let totalCost = 0;
        for (const entry of opt1Candidates) {
          if (chosen.length >= freeSlots) break;
          const c = entry.card.card.cost ?? 0;
          if (totalCost + c <= 8) {
            chosen.push(entry);
            totalCost += c;
          }
        }
      }
    } else {
      if (effect.targetIds?.length) {
        if (effect.targetIds.length !== 1) return null;
        const picked = allSummonable.find(entry => entry.card.instanceId === effect.targetIds![0]);
        if (!picked) return null;
        chosen = [picked];
      } else if (opt2Candidates.length > 0) {
        chosen = [opt2Candidates[0]];
      }
    }
    if (chosen.length === 0) return null;

    const players = { ...state.players };
    const events: import('./gameEvents').GameEvent[] = [];
    for (const { hellOwnerId, card } of chosen) {
      const hellOwner = players[hellOwnerId];
      players[hellOwnerId] = {
        ...hellOwner,
        hell: hellOwner.hell.filter(item => item.instanceId !== card.instanceId)
      };
      const summoned: CardInstance = {
        ...card,
        controllerId: effect.playerId,
        isFaceUp: true,
        isRested: false,
        attachedInstances: [],
        layerModifiers: []
      };
      players[effect.playerId] = {
        ...players[effect.playerId],
        avatarZone: [...players[effect.playerId].avatarZone, summoned]
      };
      events.push({
        type: 'AVATAR_SUMMONED',
        instanceId: summoned.instanceId,
        playerId: effect.playerId,
        eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc02-011-juti:${summoned.instanceId}`
      });
    }
    return recomputeContinuousEffects(appendGameEvents({ ...state, players }, events));
  },
  sd06_014_go_monty: ({ state, plan, effect }) => {
    if (effect.kind !== 'sd06_014_go_monty') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const targetId = effect.targetId || state.battleContext?.attackerInstanceId || state.reactionWindow?.trigger.sourceInstanceId || '';
    if (!targetId) return null;
    const target = findAvatar(state, targetId);
    if (!target) return null;
    const fieldCount =
      player.avatarZone.length +
      player.constructZone.length +
      player.magicZone.filter(card => card.instanceId !== plan.sourceInstanceId).length +
      (state.landMagicZone && state.landMagicZone.controllerId === effect.playerId ? 1 : 0);
    const handCount = player.hand.filter(card => card.instanceId !== plan.sourceInstanceId).length;
    const totalCards = fieldCount + handCount;
    const modId = `${plan.sourceInstanceId ?? 'sd06-014'}:go-monty:${state.gameEvents?.length ?? 0}`;
    return {
      ...state,
      players: {
        ...state.players,
        [target.playerId]: {
          ...state.players[target.playerId],
          avatarZone: state.players[target.playerId].avatarZone.map(avatar => avatar.instanceId === target.avatar.instanceId
            ? {
                ...avatar,
                layerModifiers: [
                  ...avatar.layerModifiers,
                  { layer: 4, powerMod: -(totalCards * 2), sourceCardId: modId, expiresAt: 'END_OF_BATTLE' }
                ]
              }
            : avatar)
        }
      }
    };
  },
  bt02_012_jack_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt02_012_jack_juti') return null;
    let next = state;
    if (next.landMagicZone) {
      const destroyed = moveCardBetweenZones(next, {
        instanceId: next.landMagicZone.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(next.landMagicZone),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!destroyed.ok) return null;
      next = destroyed.state;
    }
    const searched = searchDeck(
      next,
      effect.playerId,
      { types: ['Magic'], predicate: card => card.subtype === 'Land' },
      {
        selectCount: 1,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        destination: 'landMagicZone',
        allowDuringReaction: true,
        ...(effect.deckTargetId ? { selectedInstanceIds: [effect.deckTargetId] } : {})
      }
    );
    return searched.ok ? searched.state : null;
  },
  bt07_028_wake_self: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt07_028_wake_self') return null;
    if (state.currentPhase !== 'BATTLE' || state.battleContext) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceAvatar = player.avatarZone.find(card => card.instanceId === effect.sourceAvatarId);
    const sacrificeAvatar = player.avatarZone.find(
      card => card.instanceId === effect.sacrificeAvatarId && card.instanceId !== effect.sourceAvatarId
    );
    if (!sourceAvatar || !sacrificeAvatar) return null;
    const events = state.gameEvents ?? [];
    let lastTurnStartIdx = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].event.type === 'TURN_STARTED') {
        lastTurnStartIdx = i;
        break;
      }
    }
    const attackedThisTurn = events.slice(lastTurnStartIdx + 1).some(
      ({ event: ev }) => ev.type === 'BATTLE_ENDED' && ev.attackerId === effect.sourceAvatarId
    );
    if (!attackedThisTurn) return null;
    const sacrificed = moveCardBetweenZones(state, {
      instanceId: sacrificeAvatar.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(sacrificeAvatar),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!sacrificed.ok) return null;
    const updatedPlayer = sacrificed.state.players[effect.playerId];
    return {
      ...sacrificed.state,
      players: {
        ...sacrificed.state.players,
        [effect.playerId]: {
          ...updatedPlayer,
          avatarZone: updatedPlayer.avatarZone.map(card =>
            card.instanceId === effect.sourceAvatarId ? { ...card, isRested: false } : card
          )
        }
      }
    };
  },
  kd02_001_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_001_hand_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    if (countDistinctHellSymbolAvatars(player, 'นรก') < 7) return null;
    const sourceCard = player.hand.find(card => card.instanceId === effect.sourceCardId);
    if (!sourceCard) return null;
    if (validateAvatarSummonRules(state, effect.playerId, sourceCard, { fromZone: 'hand', viaSourceCardId: sourceCard.instanceId }) !== null) {
      return null;
    }
    if (effect.discardInstanceIds.length !== 2 || new Set(effect.discardInstanceIds).size !== 2) return null;
    if (effect.discardInstanceIds.includes(effect.sourceCardId)) return null;
    for (const discardId of effect.discardInstanceIds) {
      if (!player.hand.some(card => card.instanceId === discardId)) return null;
    }
    let next = state;
    for (const discardId of effect.discardInstanceIds) {
      const card = next.players[effect.playerId].hand.find(item => item.instanceId === discardId);
      if (!card) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId: discardId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: effect.sourceCardId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    return summoned.ok ? summoned.state : null;
  },
  kd02_001_board_wipe: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_001_board_wipe') return null;
    const sourceAvatar = findAnyCardInState(state, effect.sourceAvatarId);
    const milledState = executeMillWithHooks(state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 5,
      sourceCardName: sourceAvatar?.card.name
    });
    if (!milledState) return null;
    let next = milledState;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan, effect.sourceAvatarId);
    const destroyedAvatars: Array<{ instanceId: string; name: string; controllerId: string; cost: number; isOnlyOne?: boolean }> = [];
    for (const pid of next.playerOrder) {
      const avatars = [...(next.players[pid]?.avatarZone ?? [])];
      for (const avatar of avatars) {
        if (avatar.instanceId === effect.sourceAvatarId) continue;
        if (isCardImmuneToSourceSymbol(avatar, sourceCardSymbol)) continue;
        if (
          plan.sourceCardType === 'Magic' &&
          (avatar.immuneToAllMagic ||
            (avatar.controllerId !== plan.actorId &&
              avatar.immuneToOpponentMagicUntilTurnNumber !== undefined &&
              avatar.immuneToOpponentMagicUntilTurnNumber >= next.turnNumber))
        ) {
          continue;
        }
        const moved = moveCardBetweenZones(next, {
          instanceId: avatar.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(avatar),
          effectMove: true,
          cause: 'EFFECT',
          ...(plan.sourceCardType || sourceCardSymbol ? { preventionContext: { ...(plan.sourceCardType ? { sourceCardType: plan.sourceCardType } : {}), ...(sourceCardSymbol ? { sourceCardSymbol } : {}) } } : {})
        });
        if (!moved.ok) return null;
        next = moved.state;
        if (!next.players[pid]?.avatarZone.some(a => a.instanceId === avatar.instanceId)) {
          destroyedAvatars.push({
            instanceId: avatar.instanceId,
            name: avatar.nameOverride ?? avatar.card.name,
            controllerId: avatar.controllerId,
            cost: calculateEffectiveCost(avatar),
            isOnlyOne: avatar.card.isOnlyOne
          });
        }
      }
    }
    if (destroyedAvatars.length > 0 && postEffectDestructionReactionOpener && !next.reactionWindow && !next.pendingDestructionReplacement) {
      next = postEffectDestructionReactionOpener(next, destroyedAvatars, plan.actorId);
    }
    return next;
  },
  kd02_002_lilith_recover: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_002_lilith_recover') return null;
    const player = state.players[effect.playerId];
    if (!player || countDistinctHellSymbolAvatars(player, 'นรก') < 4) return null;
    if (effect.banishInstanceIds.length !== 2 || new Set(effect.banishInstanceIds).size !== 2) return null;
    for (const banishId of effect.banishInstanceIds) {
      if (!player.hell.some(card => card.instanceId === banishId)) return null;
    }
    let next = state;
    for (const banishId of effect.banishInstanceIds) {
      const card = next.players[effect.playerId].hell.find(item => item.instanceId === banishId);
      if (!card) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId: banishId,
        actorId: plan.actorId,
        destination: 'darkDimension',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    if (effect.recoverInstanceId) {
      const target = next.players[effect.playerId].hell.find(
        card => card.instanceId === effect.recoverInstanceId && Boolean(card.card.symbol?.includes('นรก'))
      );
      if (!target) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(target),
        effectMove: true
      });
      return moved.ok ? moved.state : null;
    }
    const choice = beginHellChoice(next, {
      effectKind: 'recover_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: effect.playerId,
      count: 1,
      cardType: 'ANY',
      symbol: 'นรก',
      destination: 'hand'
    });
    return choice.ok ? choice.state : next;
  },
  kd02_005_doctor_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_005_doctor_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const discardId = effect.discardInstanceId ?? player.hand[0]?.instanceId;
    if (!discardId) return state;
    const discardCard = player.hand.find(card => card.instanceId === discardId);
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const milled = executeMillWithHooks(discarded.state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 3,
      sourceCardName: sourceCard?.card.name ?? 'นายนิรยบาล หมอ'
    });
    if (!milled) return null;
    let next = milled;
    const updatedPlayer = next.players[effect.playerId];
    if (!updatedPlayer || getRemainingAvatarSlots(updatedPlayer) <= 0) return next;
    if (effect.hellSummonId) {
      const target = updatedPlayer.hell.find(
        card => card.instanceId === effect.hellSummonId &&
          card.card.type === 'Avatar' &&
          Boolean(card.card.symbol?.includes('นรก')) &&
          (card.card.cost ?? 0) <= 4 &&
          validateAvatarSummonRules(next, effect.playerId, card, { fromZone: 'hell' }) === null
      );
      if (!target) return null;
      const summoned = moveCardBetweenZones(next, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      return summoned.ok ? summoned.state : null;
    }
    if (!next.pendingModalChoice && !next.pendingHellChoice && !next.pendingDeckChoice) {
      const choice = beginHellChoice(next, {
        effectKind: 'summon_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        count: 1,
        cardType: 'Avatar',
        symbol: 'นรก',
        costAtMost: 4,
        destination: 'avatarZone',
        rested: false
      });
      if (choice.ok) next = choice.state;
    }
    return next;
  },
  kd02_006_attack_mill: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_006_attack_mill') return null;
    const sourceAvatar = findAnyCardInState(state, effect.sourceAvatarId);
    const milled = executeMillWithHooks(state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 1,
      sourceCardName: sourceAvatar?.card.name ?? 'นายนิรยบาล พ่อจีจ้า'
    });
    if (!milled) return null;
    const found = findAvatar(milled, effect.sourceAvatarId);
    if (!found) return milled;
    const modId = `${effect.sourceAvatarId}:kd02-006:${milled.gameEvents?.length ?? 0}`;
    return {
      ...milled,
      players: {
        ...milled.players,
        [found.playerId]: {
          ...milled.players[found.playerId],
          avatarZone: milled.players[found.playerId].avatarZone.map(avatar =>
            avatar.instanceId === effect.sourceAvatarId
              ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    { layer: 1, powerMod: 1, sourceCardId: modId, expiresAt: 'END_OF_TURN' }
                  ]
                }
              : avatar
          )
        }
      }
    };
  },
  kd02_014_blood_pact: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_014_blood_pact') return null;
    const milled = executeMillWithHooks(state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 3,
      sourceCardName: 'สัญญาเลือด'
    });
    if (!milled) return null;
    const player = milled.players[effect.playerId];
    if (!player) return null;
    const drawCount = countDistinctHellSymbolAvatars(player, 'นรก') >= 5 ? 2 : 1;
    let next = milled;
    for (let i = 0; i < drawCount; i++) {
      const top = next.players[effect.playerId]?.deck[0];
      if (!top) break;
      const drawn = moveCardBetweenZones(next, {
        instanceId: top.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!drawn.ok) return null;
      next = drawn.state;
    }
    return next;
  },
  kd02_020_hell_gate: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd02_020_hell_gate') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const discardCard = player.hand.find(
      card => card.instanceId === effect.discardInstanceId &&
        card.card.type === 'Avatar' &&
        Boolean(card.card.symbol?.includes('นรก'))
    );
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    const next = discarded.state;
    if (effect.hellSummonId) {
      const target = next.players[effect.playerId].hell.find(
        card => card.instanceId === effect.hellSummonId &&
          card.card.type === 'Avatar' &&
          cardMatchesName(card, 'นายนิรยบาล') &&
          (card.card.cost ?? 0) <= 4 &&
          validateAvatarSummonRules(next, effect.playerId, card, { fromZone: 'hell' }) === null
      );
      if (!target) return null;
      const summoned = moveCardBetweenZones(next, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      return summoned.ok ? summoned.state : null;
    }
    const choice = beginHellChoice(next, {
      effectKind: 'summon_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: effect.playerId,
      count: 1,
      cardType: 'Avatar',
      names: [{ value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' }],
      costAtMost: 4,
      destination: 'avatarZone',
      rested: false
    });
    return choice.ok ? choice.state : null;
  },
  virus_summon_from_dark_dimension: ({ state, plan, effect }) => {
    if (effect.kind !== 'virus_summon_from_dark_dimension') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const sourceCard = player.darkDimension.find(card => card.instanceId === effect.sourceCardId);
    if (!sourceCard) return null;
    const virusCountInDark = player.darkDimension.filter(
      card => card.card.type === 'Avatar' && cardMatchesName(card, 'ไวรัส')
    ).length;
    if (virusCountInDark < 5) return null;
    if (effect.discardInstanceIds.length !== 2 || new Set(effect.discardInstanceIds).size !== 2) return null;
    for (const discardId of effect.discardInstanceIds) {
      if (!player.hand.some(card => card.instanceId === discardId)) return null;
    }
    let next = state;
    for (const discardId of effect.discardInstanceIds) {
      const card = next.players[effect.playerId].hand.find(item => item.instanceId === discardId);
      if (!card) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId: discardId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: effect.sourceCardId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    return summoned.ok ? summoned.state : null;
  },
  bt11_020_blaster_last_words: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_020_blaster_last_words') return null;
    const sourceCard = findAnyCardInState(state, effect.sourceCardId);
    const sourceName = sourceCard?.card.name ?? 'ไวรัสแห่งการแพร่เชื้อ บลาสเตอร์';
    let next = state;
    const directMilled: CardInstance[] = [];
    for (const pid of next.playerOrder) {
      const milled = executeMillWithHooks(next, {
        actorId: effect.playerId,
        targetPlayerId: pid,
        count: 2,
        sourceCardName: sourceName,
        directMilledOut: directMilled
      });
      if (!milled) return null;
      next = milled;
    }
    const milledAvatars = directMilled.filter(c => c.card.type === 'Avatar').length;
    if (milledAvatars < 3) return next;
    const owner = next.players[effect.playerId];
    if (!owner) return next;
    const slots = Math.min(2, getRemainingAvatarSlots(owner));
    if (slots <= 0) return next;
    const eligibleDark = owner.darkDimension.filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไวรัส') &&
        validateAvatarSummonRules(next, effect.playerId, c, { fromZone: 'hell' }) === null
    );
    const chosen: CardInstance[] = [];
    const seenNames = new Set<string>();
    const pool = effect.darkSummonIds?.length
      ? effect.darkSummonIds.map(id => eligibleDark.find(c => c.instanceId === id)).filter((c): c is CardInstance => Boolean(c))
      : eligibleDark;
    for (const card of pool) {
      if (chosen.length >= slots) break;
      const name = card.nameOverride ?? card.card.name;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      chosen.push(card);
    }
    for (const card of chosen) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  },
  bt11_021_trojan_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_021_trojan_summon') return null;
    const sourceCard = findAnyCardInState(state, effect.sourceCardId);
    const sourceName = sourceCard?.card.name ?? 'ไวรัสแห่งการช่วงชิง โทรจัน';
    let next = state;
    const directMilled: CardInstance[] = [];
    for (const pid of next.playerOrder) {
      const milled = executeMillWithHooks(next, {
        actorId: effect.playerId,
        targetPlayerId: pid,
        count: 3,
        sourceCardName: sourceName,
        directMilledOut: directMilled
      });
      if (!milled) return null;
      next = milled;
    }
    const milledAvatars = directMilled.filter(c => c.card.type === 'Avatar').length;
    if (milledAvatars < 4) return next;
    const allOppAvatars = next.playerOrder
      .filter(id => id !== effect.playerId)
      .flatMap(id => (next.players[id]?.avatarZone ?? []).map(avatar => ({ ownerId: id, avatar })));
    const debuffEntry = effect.debuffTargetId
      ? allOppAvatars.find(entry => entry.avatar.instanceId === effect.debuffTargetId)
      : allOppAvatars[0];
    const oppId = debuffEntry?.ownerId;
    const debuffTarget = debuffEntry?.avatar;
    if (debuffTarget && oppId) {
      const targeting = preventTargeting(next, plan.actorId, debuffTarget.instanceId);
      if (targeting.prevented) {
        next = targeting.state;
      } else {
        const modId = `${effect.sourceCardId || 'bt11-021'}:debuff:${next.gameEvents?.length ?? 0}`;
        next = {
          ...next,
          players: {
            ...next.players,
            [oppId]: {
              ...next.players[oppId],
              avatarZone: next.players[oppId].avatarZone.map(avatar =>
                avatar.instanceId === debuffTarget.instanceId
                  ? {
                      ...avatar,
                      layerModifiers: [
                        ...avatar.layerModifiers,
                        { layer: 1, powerMod: -2, sourceCardId: modId, expiresAt: 'END_OF_TURN' }
                      ]
                    }
                  : avatar
              )
            }
          }
        };
      }
    }
    const ownVirusAvatars = (next.players[effect.playerId]?.avatarZone ?? []).filter(a => cardMatchesName(a, 'ไวรัส'));
    const buffTarget = effect.buffTargetId
      ? ownVirusAvatars.find(a => a.instanceId === effect.buffTargetId)
      : ownVirusAvatars[0];
    if (buffTarget) {
      const modId = `${effect.sourceCardId || 'bt11-021'}:buff:${next.gameEvents?.length ?? 0}`;
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...next.players[effect.playerId],
            avatarZone: next.players[effect.playerId].avatarZone.map(avatar =>
              avatar.instanceId === buffTarget.instanceId
                ? {
                    ...avatar,
                    layerModifiers: [
                      ...avatar.layerModifiers,
                      { layer: 1, powerMod: 2, sourceCardId: modId, expiresAt: 'END_OF_TURN' }
                    ]
                  }
                : avatar
            )
          }
        }
      };
    }
    return next;
  },
  bt11_022_creeper_attack: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_022_creeper_attack') return null;
    const sourceCard = findAnyCardInState(state, effect.sourceCardId);
    const sourceName = sourceCard?.card.name ?? 'ไวรัสแห่งความเป็นไปได้ ครีปเปอร์';
    let next = state;
    const directMilled: CardInstance[] = [];
    for (const pid of next.playerOrder) {
      const milled = executeMillWithHooks(next, {
        actorId: effect.playerId,
        targetPlayerId: pid,
        count: 3,
        sourceCardName: sourceName,
        directMilledOut: directMilled
      });
      if (!milled) return null;
      next = milled;
    }
    const milledAvatars = directMilled.filter(c => c.card.type === 'Avatar').length;
    if (milledAvatars < 4) return next;
    const preferredOppId = next.battleContext?.targetPlayerId && next.battleContext.targetPlayerId !== effect.playerId
      ? next.battleContext.targetPlayerId
      : undefined;
    const allOppAvatars = next.playerOrder
      .filter(id => id !== effect.playerId)
      .flatMap(id => (next.players[id]?.avatarZone ?? []).map(avatar => ({ ownerId: id, avatar })));
    const targetEntry = effect.targetAvatarId
      ? allOppAvatars.find(entry => entry.avatar.instanceId === effect.targetAvatarId)
      : (preferredOppId ? allOppAvatars.find(entry => entry.ownerId === preferredOppId) : undefined) ?? allOppAvatars[0];
    const oppId = targetEntry?.ownerId;
    const target = targetEntry?.avatar;
    if (!target || !oppId) return next;
    const targeting = preventTargeting(next, plan.actorId, target.instanceId);
    if (targeting.prevented) return targeting.state;
    const modId = `${effect.sourceCardId || 'bt11-022'}:zero:${next.gameEvents?.length ?? 0}`;
    return {
      ...next,
      players: {
        ...next.players,
        [oppId]: {
          ...next.players[oppId],
          avatarZone: next.players[oppId].avatarZone.map(avatar =>
            avatar.instanceId === target.instanceId
              ? {
                  ...avatar,
                  abilitiesBlankedUntilTurnNumber: next.turnNumber,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    { layer: 1, powerMod: 0, powerSet: 0, sourceCardId: modId, expiresAt: 'END_OF_TURN' }
                  ]
                }
              : avatar
          )
        }
      }
    };
  },
  bt11_059_install_drive: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_059_install_drive') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const eligibleHell = player.hell.filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไวรัส') && !c.card.isOnlyOne
    );
    const toBanish = effect.banishIds?.length
      ? effect.banishIds.map(id => eligibleHell.find(c => c.instanceId === id)).filter((c): c is CardInstance => Boolean(c))
      : eligibleHell.slice(0, 2);
    if (toBanish.length < 2) return null;
    let next = state;
    for (const card of toBanish.slice(0, 2)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'darkDimension',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    const updated = next.players[effect.playerId];
    const virusInDark = updated.darkDimension.filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไวรัส')
    );
    if (virusInDark.length < 5 || getRemainingAvatarSlots(updated) <= 0) return next;
    const summonTarget = effect.darkSummonId
      ? virusInDark.find(c => c.instanceId === effect.darkSummonId)
      : virusInDark.find(c => validateAvatarSummonRules(next, effect.playerId, c, { fromZone: 'hell' }) === null);
    if (!summonTarget) return next;
    const summoned = moveCardBetweenZones(next, {
      instanceId: summonTarget.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    return summoned.ok ? summoned.state : null;
  },
  bt11_060_hijack_react: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_060_hijack_react') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const eligibleHell = player.hell.filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไวรัส') && !c.card.isOnlyOne
    );
    const banishCard = effect.banishId
      ? eligibleHell.find(c => c.instanceId === effect.banishId)
      : eligibleHell[0];
    if (!banishCard) return null;
    const banished = moveCardBetweenZones(state, {
      instanceId: banishCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(banishCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    const next = banished.state;
    const targetId = effect.targetId || next.battleContext?.attackerInstanceId || next.reactionWindow?.trigger.sourceInstanceId || '';
    if (!targetId) return null;
    const found = findAvatar(next, targetId);
    if (!found) return null;
    const modId = `${plan.sourceInstanceId ?? 'bt11-060'}:hijack:${next.gameEvents?.length ?? 0}`;
    return {
      ...next,
      players: {
        ...next.players,
        [found.playerId]: {
          ...next.players[found.playerId],
          avatarZone: next.players[found.playerId].avatarZone.map(avatar =>
            avatar.instanceId === found.avatar.instanceId
              ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    { layer: 4, powerMod: 0, powerSet: 0, sourceCardId: modId, expiresAt: 'END_OF_BATTLE' }
                  ]
                }
              : avatar
          )
        }
      }
    };
  },
  bt11_069_malware_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_069_malware_zone') return null;
    const player = state.players[effect.playerId];
    const survivingOpponents = state.playerOrder.filter(id => id !== effect.playerId && (state.players[id]?.deck.length ?? 0) > 0);
    if (!player || survivingOpponents.length === 0) return null;
    const eligibleHell = player.hell.filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไวรัส') && !c.card.isOnlyOne
    );
    const banishCard = effect.banishId
      ? eligibleHell.find(c => c.instanceId === effect.banishId)
      : eligibleHell[0];
    if (!banishCard) return null;
    const banished = moveCardBetweenZones(state, {
      instanceId: banishCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(banishCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    let next = banished.state;
    // In Ad-Mua, "ฝ่ายตรงข้าม" on Malware Zone applies mill 1 to every surviving opponent.
    for (const opponentId of survivingOpponents) {
      const milled = executeMillWithHooks(next, {
        actorId: effect.playerId,
        targetPlayerId: opponentId,
        count: 1,
        sourceCardName: 'มัลแวร์โซน'
      });
      if (!milled) return null;
      next = milled;
    }
    return next;
  },
  bt09_030_lapine_hell_activate: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_030_lapine_hell_activate') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceCard = player.hell.find(c => c.instanceId === effect.sourceCardId);
    if (!sourceCard) return null;
    const banished = moveCardBetweenZones(state, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(sourceCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    const directMilled: CardInstance[] = [];
    const milled = executeMillWithHooks(banished.state, {
      actorId: effect.playerId,
      targetPlayerId: effect.playerId,
      count: 3,
      sourceCardName: sourceCard.card.name,
      directMilledOut: directMilled
    });
    if (!milled) return null;
    let next = milled;
    const topDeck = next.players[effect.playerId]?.deck[0];
    if (topDeck) {
      const drawn = moveCardBetweenZones(next, {
        instanceId: topDeck.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!drawn.ok) return null;
      next = drawn.state;
    }
    const milledPolygons = directMilled.filter(
      c => (cardMatchesName(c, 'โพลีกอน') || cardMatchesName(c, 'โพลิกอน')) &&
        next.players[effect.playerId].hell.some(h => h.instanceId === c.instanceId)
    );
    const chosenPolygon = milledPolygons.find(c => cardMatchesName(c, 'ลูเซเน่')) ?? milledPolygons[0];
    if (chosenPolygon) {
      const isLucene = cardMatchesName(chosenPolygon, 'ลูเซเน่') && chosenPolygon.card.type === 'Avatar';
      const canSummonLucene = isLucene &&
        (effect.preferSummonLucene ?? true) &&
        getRemainingAvatarSlots(next.players[effect.playerId]) > 0 &&
        validateAvatarSummonRules(next, effect.playerId, chosenPolygon, { fromZone: 'hell' }) === null;
      const moved = moveCardBetweenZones(next, {
        instanceId: chosenPolygon.instanceId,
        actorId: plan.actorId,
        destination: canSummonLucene ? 'avatarZone' : 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  },
  bt09_031_lucene_copy_magic: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_031_lucene_copy_magic') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (player.usedMagicTypesThisTurn.has('Normal')) return null;
    const discardCard = player.hand.find(c => c.instanceId === effect.discardInstanceId);
    if (!discardCard) return null;
    const magicCard = player.hell.find(
      c => c.instanceId === effect.banishMagicId &&
        c.card.type === 'Magic' &&
        c.card.subtype === 'Normal' &&
        !c.card.isOnlyOne
    );
    if (!magicCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    const banished = moveCardBetweenZones(discarded.state, {
      instanceId: magicCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(magicCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    const nextUsed = new Set(banished.state.players[effect.playerId].usedMagicTypesThisTurn);
    nextUsed.add('Normal');
    let next: GameState = {
      ...banished.state,
      players: {
        ...banished.state.players,
        [effect.playerId]: {
          ...banished.state.players[effect.playerId],
          usedMagicTypesThisTurn: nextUsed
        }
      }
    };
    if (magicAbilityExecutor) {
      const executed = magicAbilityExecutor(next, effect.playerId, magicCard, effect.copiedTargetId);
      next = executed.state;
    }
    return next;
  },
  bt06_049_generals_secret_plan: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt06_049_generals_secret_plan') return null;
    const actor = state.players[effect.playerId];
    if (!actor) return null;
    const generalCandidates = actor.avatarZone.filter(c => cardMatchesName(c, 'พลเอก'));
    const chosenSacrifices: CardInstance[] = [];
    const seenGeneralNames = new Set<string>();
    const sacrificePool = effect.sacrificeIds?.length
      ? effect.sacrificeIds.map(id => generalCandidates.find(c => c.instanceId === id)).filter((c): c is CardInstance => Boolean(c))
      : generalCandidates;
    for (const card of sacrificePool) {
      if (chosenSacrifices.length >= 3) break;
      const primaryName = card.nameOverride ?? card.card.name;
      if (seenGeneralNames.has(primaryName)) continue;
      seenGeneralNames.add(primaryName);
      chosenSacrifices.push(card);
    }
    if (chosenSacrifices.length < 3) return null;

    let next = state;
    // 1. Cost: send 3 distinct-named "พลเอก" Avatars from own Avatar Zone to Hell.
    for (const sac of chosenSacrifices) {
      const moved = moveCardBetweenZones(next, {
        instanceId: sac.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(sac),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }

    // 2. Effect: send ALL cards on opponent's field (avatarZone, constructZone, magicZone) and hand to Hell.
    for (const oppId of next.playerOrder.filter(id => id !== effect.playerId)) {
      const opp = next.players[oppId];
      if (!opp) continue;
      const fieldAndHand = [...opp.avatarZone, ...opp.constructZone, ...opp.magicZone, ...opp.hand];
      for (const card of fieldAndHand) {
        if (
          card.card.type === 'Avatar' &&
          plan.sourceCardType === 'Magic' &&
          card.immuneToOpponentMagicUntilTurnNumber !== undefined &&
          card.immuneToOpponentMagicUntilTurnNumber >= next.turnNumber
        ) {
          continue;
        }
        const moved = moveCardBetweenZones(next, {
          instanceId: card.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(card),
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
    }

    // 3. Summon up to 3 distinct-named "ทหาร" or "รด." Avatars from actor's Deck to Avatar Zone, then shuffle.
    const refreshedActor = next.players[effect.playerId];
    if (!refreshedActor) return null;
    const slots = Math.min(3, getRemainingAvatarSlots(refreshedActor));
    if (slots > 0) {
      const deckCandidates = refreshedActor.deck.filter(
        c => c.card.type === 'Avatar' && (cardMatchesName(c, 'ทหาร') || cardMatchesName(c, 'รด.'))
      );
      const chosenSummons: CardInstance[] = [];
      const seenNames = new Set<string>();
      const summonPool = effect.deckSummonIds?.length
        ? effect.deckSummonIds.map(id => deckCandidates.find(c => c.instanceId === id)).filter((c): c is CardInstance => Boolean(c))
        : deckCandidates;
      for (const card of summonPool) {
        if (chosenSummons.length >= slots) break;
        const primaryName = card.nameOverride ?? card.card.name;
        if (seenNames.has(primaryName)) continue;
        seenNames.add(primaryName);
        chosenSummons.push(card);
      }
      for (const summonCard of chosenSummons) {
        const moved = moveCardBetweenZones(next, {
          instanceId: summonCard.instanceId,
          actorId: plan.actorId,
          destination: 'avatarZone',
          destinationPlayerId: effect.playerId,
          effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
    }

    // 4. Shuffle actor's Deck.
    const postActor = next.players[effect.playerId];
    if (postActor && postActor.deck.length > 1) {
      const shuffled = [...postActor.deck];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      next = {
        ...next,
        players: { ...next.players, [effect.playerId]: { ...postActor, deck: shuffled } }
      };
    }
    return recomputeContinuousEffects(next);
  },
  bt08_039_rotc_king_scout: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt08_039_rotc_king_scout') return null;
    const actor = state.players[effect.playerId];
    if (!actor || actor.deck.length === 0) return null;
    const scouted = actor.deck.slice(0, 2);
    let next = appendGameEvents(state, [{
      type: 'DECK_SCOUTED',
      deckOwnerId: effect.playerId,
      viewerId: effect.playerId,
      cardInstanceIds: scouted.map(c => c.instanceId),
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt08-039-scout:${effect.sourceCardId}`
    }]);
    const eligible = scouted.filter(c =>
      c.card.type === 'Avatar' &&
      (cardMatchesName(c, 'ทหาร') || cardMatchesName(c, 'รด.')) &&
      (c.card.symbol ?? '').includes('คน') &&
      !cardMatchesName(c, 'ราชา รด.', true)
    );
    const chosen = effect.preferredSummonId
      ? eligible.find(c => c.instanceId === effect.preferredSummonId)
      : eligible[0];
    if (chosen && getRemainingAvatarSlots(next.players[effect.playerId]) > 0) {
      const moved = moveCardBetweenZones(next, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      // BT08-039's own automatic +1 POWER trigger when a "ทหาร"/"รด." Avatar enters Avatar Zone.
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...next.players[effect.playerId],
            avatarZone: next.players[effect.playerId].avatarZone.map(av =>
              av.instanceId === effect.sourceCardId && !isCardAbilitiesBlanked(av, next.turnNumber)
                ? {
                    ...av,
                    layerModifiers: [
                      ...av.layerModifiers,
                      { layer: 1, powerMod: 1, sourceCardId: `bt08-039:${chosen.instanceId}` }
                    ]
                  }
                : av
            )
          }
        }
      };
    }
    // Shuffle remaining cards back into Deck.
    const postActor = next.players[effect.playerId];
    if (postActor && postActor.deck.length > 1) {
      const shuffled = [...postActor.deck];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      next = {
        ...next,
        players: { ...next.players, [effect.playerId]: { ...postActor, deck: shuffled } }
      };
    }
    return recomputeContinuousEffects(next);
  },
  cc01_019_silent_lieutenant_lock: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_019_silent_lieutenant_lock') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.playerId === effect.playerId) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType);
    if (targeting.prevented) return targeting.state;
    const opp = state.players[found.playerId];
    if (!opp) return null;
    const avatarZone = opp.avatarZone.map(avatar => {
      if (avatar.instanceId !== effect.targetId) return avatar;
      const existingLocks = avatar.wakeLockedByInstanceIds ?? [];
      const nextLocks = existingLocks.includes(effect.sourceCardId)
        ? existingLocks
        : [...existingLocks, effect.sourceCardId];
      return {
        ...avatar,
        isRested: true,
        wakeLockedByInstanceIds: nextLocks
      };
    });
    return {
      ...state,
      players: { ...state.players, [found.playerId]: { ...opp, avatarZone } }
    };
  },
  bt05_074_free_summon_cost4: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt05_074_free_summon_cost4') return null;
    const actor = state.players[effect.playerId];
    if (!actor || getRemainingAvatarSlots(actor) <= 0) return state;
    const eligible = actor.hand.filter(c =>
      c.card.type === 'Avatar' &&
      (c.card.cost ?? 0) <= 4 &&
      (!effect.color || c.card.color === effect.color) &&
      validateAvatarSummonRules(state, effect.playerId, c, { fromZone: 'hand' }) === null
    );
    const chosen = effect.handAvatarId
      ? eligible.find(c => c.instanceId === effect.handAvatarId)
      : [...eligible].sort((a, b) => (b.card.cost ?? 0) - (a.card.cost ?? 0) || (b.card.power ?? 0) - (a.card.power ?? 0))[0];
    if (!chosen) return state;
    const moved = moveCardBetweenZones(state, {
      instanceId: chosen.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    return moved.ok ? recomputeContinuousEffects(moved.state) : state;
  },
  set_avatar_rest: ({ state, plan, effect }) => {
    if (effect.kind !== 'set_avatar_rest') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId, plan.sourceCardType, resolvePlanSourceSymbol(state, plan));
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const nextRested = effect.toggle ? !found.avatar.isRested : effect.rested;
    return {
      ...state,
      players: {
        ...state.players,
        [found.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(card => card.instanceId === effect.targetId ? { ...card, isRested: nextRested } : card),
          magicZone: player.magicZone.map(card => card.instanceId === effect.targetId ? { ...card, isRested: nextRested } : card)
        }
      }
    };
  },
  discard_cards: ({ state, plan, effect }) => {
    if (effect.kind !== 'discard_cards' || !Number.isSafeInteger(effect.count) || effect.count < 1) return null;
    const player = state.players[effect.playerId];
    if (!player || player.hand.length === 0) return null;
    const toDiscardCount = Math.min(effect.count, player.hand.length);
    const candidates = [...player.hand];
    const picked: CardInstance[] = [];
    if (effect.instanceIds?.length) {
      if (new Set(effect.instanceIds).size !== effect.instanceIds.length || effect.instanceIds.length !== toDiscardCount) {
        return null;
      }
      for (const id of effect.instanceIds) {
        const card = player.hand.find(c => c.instanceId === id);
        if (!card) return null;
        picked.push(card);
      }
    } else if (effect.random) {
      const rand = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:discard:${effect.playerId}`);
      for (let i = 0; i < toDiscardCount && candidates.length > 0; i += 1) {
        const idx = Math.floor(rand() * candidates.length);
        picked.push(candidates.splice(idx, 1)[0]);
      }
    } else {
      picked.push(...candidates.slice(0, toDiscardCount));
    }
    let next = state;
    for (const card of picked) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return next;
  },
  summon_from_hand: ({ state, plan, effect }) => {
    if (effect.kind !== 'summon_from_hand') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const handCard = player.hand.find(c => c.instanceId === effect.instanceId && c.card.type === 'Avatar');
    if (!handCard) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: handCard.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return null;
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    let next = moved.state;
    if (effect.rested || (sourceCard && sourceCard.instanceId !== handCard.instanceId)) {
      const p = next.players[effect.playerId];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...p,
            avatarZone: p.avatarZone.map(c => c.instanceId === handCard.instanceId
              ? {
                  ...c,
                  ...(effect.rested ? { isRested: true } : {}),
                  ...(sourceCard && sourceCard.instanceId !== handCard.instanceId ? { summonedByCardName: sourceCard.card.name } : {})
                }
              : c)
          }
        }
      };
    }
    return recomputeContinuousEffects(next);
  },
  grant_destruction_shield: ({ state, plan, effect }) => {
    if (effect.kind !== 'grant_destruction_shield') return null;
    const avatarFound = findAvatar(state, effect.targetId);
    let targetPlayerId = avatarFound?.playerId;
    if (!targetPlayerId) {
      for (const pid of state.playerOrder) {
        if (state.players[pid]?.constructZone.some(c => c.instanceId === effect.targetId)) {
          targetPlayerId = pid;
          break;
        }
      }
    }
    if (!targetPlayerId) return null;
    const player = state.players[targetPlayerId];
    if (!player) return null;
    const shieldId = `ai-shield-${effect.targetId}-${state.turnNumber}-${state.eventLog.length}`;
    const hasCondition = effect.attackerPowerLessThan !== undefined || effect.sourceCardType !== undefined || effect.combatOnly === true;
    const shield = {
      id: shieldId,
      kind: 'DESTRUCTION' as const,
      mode: 'AUTOMATIC' as const,
      sourceControllerId: plan.actorId,
      ...(effect.combatOnly ? {} : { usesRemaining: 1 }),
      expiresAt: 'END_OF_TURN' as const,
      ...(hasCondition
        ? {
            condition: {
              ...(effect.attackerPowerLessThan !== undefined ? { attackerPowerLessThan: effect.attackerPowerLessThan } : {}),
              ...(effect.sourceCardType ? { sourceCardType: effect.sourceCardType } : {}),
              ...(effect.combatOnly ? { combatOnly: true } : {})
            }
          }
        : {})
    };
    return {
      ...state,
      players: {
        ...state.players,
        [targetPlayerId]: {
          ...player,
          avatarZone: player.avatarZone.map(card => card.instanceId === effect.targetId
            ? { ...card, preventionShields: [...(card.preventionShields ?? []), shield] }
            : card),
          magicZone: player.magicZone.map(card => card.instanceId === effect.targetId
            ? { ...card, preventionShields: [...(card.preventionShields ?? []), shield] }
            : card),
          constructZone: player.constructZone.map(card => card.instanceId === effect.targetId
            ? { ...card, preventionShields: [...(card.preventionShields ?? []), shield] }
            : card)
        }
      }
    };
  },
  grant_control_change_immunity: ({ state, effect }) => {
    if (effect.kind !== 'grant_control_change_immunity') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const player = state.players[found.playerId];
    return {
      ...state,
      players: {
        ...state.players,
        [found.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(card => card.instanceId === effect.targetId
            ? { ...card, controlChangeImmune: true }
            : card)
        }
      }
    };
  },
  send_to_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'send_to_hell' || !effect.targetId) return null;
    const card = findAnyCardInState(state, effect.targetId);
    if (!card || card.card.type === 'Life') return null;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan);
    if (isCardImmuneToSourceSymbol(card, sourceCardSymbol)) return state;
    const wasAvatarOnField = Boolean(
      card.card.type === 'Avatar' &&
      state.players[card.controllerId]?.avatarZone.some(av => av.instanceId === card.instanceId)
    );
    const moved = moveCardBetweenZones(state, {
      instanceId: card.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(card),
      effectMove: true,
      cause: 'EFFECT',
      ...(plan.sourceCardType || sourceCardSymbol ? { preventionContext: { ...(plan.sourceCardType ? { sourceCardType: plan.sourceCardType } : {}), ...(sourceCardSymbol ? { sourceCardSymbol } : {}) } } : {})
    });
    if (!moved.ok) return null;
    const actuallyLeftField = Boolean(
      wasAvatarOnField &&
      !moved.state.players[card.controllerId]?.avatarZone.some(av => av.instanceId === card.instanceId)
    );
    if (actuallyLeftField && postEffectDestructionReactionOpener && !moved.state.reactionWindow && !moved.state.pendingDestructionReplacement) {
      return postEffectDestructionReactionOpener(
        moved.state,
        [{
          instanceId: card.instanceId,
          name: card.nameOverride ?? card.card.name,
          controllerId: card.controllerId,
          cost: calculateEffectiveCost(card),
          isOnlyOne: card.card.isOnlyOne
        }],
        plan.actorId
      );
    }
    return moved.state;
  },
  equip_modification: ({ state, effect }) => {
    if (effect.kind !== 'equip_modification') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (effect.countsAsModificationMagic && player.usedMagicTypesThisTurn.has('Modification')) return null;

    let source: CardInstance | undefined;
    let originZone: 'hand' | 'magicZone' | 'hell' | undefined;
    for (const z of ['hand', 'magicZone', 'hell'] as const) {
      const found = player[z].find(card => card.instanceId === effect.sourceInstanceId);
      if (found) {
        source = found;
        originZone = z;
        break;
      }
    }
    if (!source || !originZone) return null;
    if (originZone !== 'magicZone' && validateSacredTreasureControlLimit(state, effect.playerId, source)) return null;

    const host = findAvatar(state, effect.targetAvatarId);
    if (!host) return null;
    const legality = checkModificationEquip(source.card, host.avatar.card, host.avatar, effect.playerId);
    if (!legality.legal) return null;

    const attachedCard: CardInstance = {
      ...source,
      controllerId: effect.playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const nextUsedTypes = effect.countsAsModificationMagic
      ? new Set([...player.usedMagicTypesThisTurn, 'Modification' as const])
      : player.usedMagicTypesThisTurn;

    const nextPlayers: GameState['players'] = { ...state.players };
    nextPlayers[effect.playerId] = {
      ...player,
      usedMagicTypesThisTurn: nextUsedTypes,
      [originZone]: player[originZone].filter(card => card.instanceId !== source!.instanceId)
    };
    const hostPlayer = nextPlayers[host.playerId];
    nextPlayers[host.playerId] = {
      ...hostPlayer,
      avatarZone: hostPlayer.avatarZone.map(av =>
        av.instanceId === host.avatar.instanceId
          ? { ...av, attachedInstances: [...av.attachedInstances, attachedCard] }
          : av
      )
    };
    return recomputeContinuousEffects({
      ...state,
      players: nextPlayers
    });
  },
  bt01_042_ricky_counterfeiter: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt01_042_ricky_counterfeiter') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;

    const sourceInstanceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!sourceInstanceId) return null;
    let sourceCard: CardInstance | undefined;
    let sourceZone: 'magicZone' | 'hand' | 'hell' | undefined;
    for (const z of ['magicZone', 'hand', 'hell'] as const) {
      const found = player[z].find(card => card.instanceId === sourceInstanceId);
      if (found) {
        sourceCard = found;
        sourceZone = z;
        break;
      }
    }
    if (!sourceCard || !sourceZone) return null;

    const stealableTargets: CardInstance[] = [];
    for (const oppId of state.playerOrder) {
      if (oppId === effect.playerId) continue;
      const opp = state.players[oppId];
      if (!opp) continue;
      for (const av of opp.avatarZone) {
        const hasDuoPartner = Boolean(av.duoWithInstanceId) || opp.avatarZone.some(other => other.duoWithInstanceId === av.instanceId);
        if (av.card.type === 'Avatar' && av.isRested && !av.controlChangeImmune && !hasDuoPartner) {
          stealableTargets.push(av);
        }
      }
    }

    const targetAvatar = effect.targetId
      ? stealableTargets.find(av => av.instanceId === effect.targetId)
      : stealableTargets.length === 1
        ? stealableTargets[0]
        : undefined;
    if (!targetAvatar) return null;

    const targeting = preventTargeting(state, plan.actorId, targetAvatar.instanceId);
    if (targeting.prevented) return targeting.state;

    const stolen = changeAvatarControl(state, plan.actorId, targetAvatar.instanceId, effect.playerId);
    if (!stolen.ok) return null;

    const afterStealPlayer = stolen.state.players[effect.playerId];
    if (!afterStealPlayer) return null;
    const attachedRicky: CardInstance = {
      ...sourceCard,
      originalOwnerId: getOriginalOwnerId(sourceCard),
      controllerId: effect.playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: [],
      originalCardBeforeTransform: sourceCard.originalCardBeforeTransform ?? sourceCard.card,
      card: { ...sourceCard.card, subtype: 'Modification' }
    };

    const nextPlayers: GameState['players'] = {
      ...stolen.state.players,
      [effect.playerId]: {
        ...afterStealPlayer,
        [sourceZone]: afterStealPlayer[sourceZone].filter(card => card.instanceId !== sourceCard!.instanceId),
        avatarZone: afterStealPlayer.avatarZone.map(av =>
          av.instanceId === targetAvatar.instanceId
            ? { ...av, attachedInstances: [...av.attachedInstances, attachedRicky] }
            : av
        )
      }
    };
    const recomputed = recomputeContinuousEffects({
      ...stolen.state,
      players: nextPlayers
    });
    return appendGameEvents(recomputed, [{
      type: 'EFFECT_RESOLVED',
      actorId: plan.actorId,
      effectKind: 'bt01_042_ricky_counterfeiter',
      eventId: `${recomputed.id}:${recomputed.gameEvents?.length ?? 0}:bt01-042:${sourceCard.instanceId}:${targetAvatar.instanceId}`
    }]);
  },
  summon_from_deck: ({ state, plan, effect }) => {
    if (effect.kind !== 'summon_from_deck') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    let next = state;
    if (effect.banishInstanceId || effect.banishTypeFromDeck) {
      const currentOwner = next.players[effect.playerId];
      const banishCandidate = effect.banishInstanceId
        ? currentOwner.deck.find(c => c.instanceId === effect.banishInstanceId)
        : currentOwner.deck.find(c => c.card.type === effect.banishTypeFromDeck);
      if (!banishCandidate) return null;
      const banished = moveCardBetweenZones(next, {
        instanceId: banishCandidate.instanceId,
        actorId: plan.actorId,
        destination: 'darkDimension',
        destinationPlayerId: getOriginalOwnerId(banishCandidate),
        effectMove: true
      });
      if (!banished.ok) return null;
      next = banished.state;
    }
    const afterBanishOwner = next.players[effect.playerId];
    const norm = (value: string) => value.replace(/\s+/g, '');
    const targetCard = effect.instanceId
      ? afterBanishOwner.deck.find(c => c.instanceId === effect.instanceId && c.card.type === 'Avatar')
      : afterBanishOwner.deck.find(c => c.card.type === 'Avatar' &&
          (!effect.nameIncludes || norm(c.card.name).includes(norm(effect.nameIncludes))));
    if (!targetCard) return null;
    const moved = moveCardBetweenZones(next, {
      instanceId: targetCard.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return null;
    next = moved.state;
    const sourceCard = plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId) : undefined;
    const stampedBy = effect.summonedByCardName ?? sourceCard?.card.name;
    const updatedOwner = next.players[effect.playerId];
    const shuffledDeck = [...updatedOwner.deck];
    const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:summon-deck:${targetCard.instanceId}`);
    for (let i = shuffledDeck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [shuffledDeck[i], shuffledDeck[j]] = [shuffledDeck[j], shuffledDeck[i]];
    }
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...updatedOwner,
          deck: shuffledDeck,
          avatarZone: updatedOwner.avatarZone.map(item => item.instanceId === targetCard.instanceId
            ? {
                ...item,
                isFaceUp: true,
                isRested: false,
                layerModifiers: [],
                ...(stampedBy && stampedBy !== item.card.name ? { summonedByCardName: stampedBy } : {})
              }
            : item)
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [
      { type: 'AVATAR_SUMMONED', instanceId: targetCard.instanceId, playerId: effect.playerId, eventId: `${next.id}:${baseSeq}:summon-deck:${targetCard.instanceId}` },
      { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: shuffledDeck.length, eventId: `${next.id}:${baseSeq + 1}:shuffle-summon-deck:${targetCard.instanceId}` }
    ]));
  },
  declare_alternative_win: ({ state, plan, effect }) => {
    if (effect.kind !== 'declare_alternative_win') return null;
    const winner = state.players[effect.winnerId];
    if (!winner) return null;
    if (effect.condition?.kind === 'OPPONENT_FACEDOWN_LIFE_AT_MOST') {
      const targetPlayer = state.players[effect.condition.targetPlayerId];
      if (!targetPlayer) return null;
      const facedownCount = targetPlayer.lifeDeck.filter(l => !l.isFaceUp).length;
      if (facedownCount > effect.condition.maxFacedown) {
        const flipCount = effect.condition.fallbackFlipCount ?? 0;
        if (flipCount <= 0) return state;
        return defaultHandlers.flip_life({
          state,
          plan,
          effect: { kind: 'flip_life', playerId: targetPlayer.id, face: 'up', count: flipCount, allowWhileCritical: true }
        });
      }
    } else if (effect.condition?.kind === 'DARK_DIMENSION_NAMED_COUNT_AT_LEAST') {
      const cond = effect.condition;
      const player = state.players[cond.playerId];
      if (!player) return null;
      const count = player.darkDimension.filter(c => cardMatchesName(c, cond.nameIncludes)).length;
      if (count < cond.minCount) return state;
    } else if (effect.condition?.kind === 'SHINING_JOURNEY_TRIPTIKA') {
      const player = state.players[effect.condition.playerId];
      if (!player) return null;
      const has3Triptika = player.magicZone.filter(c => cardMatchesName(c, 'พระไตรปิฎก')).length >= 3;
      const hasAllPilgrims = ['พระถังซัมจั๋ง', 'ซุนหงอคง', 'ตือโป๊ยก่าย', 'ซัวเจ๋ง'].every(name =>
        player.avatarZone.some(a => cardMatchesName(a, name)));
      if (!has3Triptika || !hasAllPilgrims) return state;
    }
    const baseSeq = state.gameEvents?.length ?? 0;
    const logged: GameState = {
      ...state,
      winnerId: effect.winnerId,
      winReason: effect.reason,
      eventLog: [
        ...state.eventLog,
        { timestamp: Date.now(), type: 'ALTERNATIVE_WIN', description: `${winner.name} ชนะเกมทันที (${effect.reason})`, actorId: plan.actorId }
      ]
    };
    return appendGameEvents(logged, [{
      type: 'ALTERNATIVE_WIN',
      winnerId: effect.winnerId,
      reason: effect.reason,
      actorId: plan.actorId,
      eventId: `${state.id}:${baseSeq}:alt-win:${effect.winnerId}`
    }]);
  },
  bt05_059_black_code: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt05_059_black_code') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const targetPlayerId = effect.targetPlayerId ?? state.playerOrder.find(id =>
      id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    if (!targetPlayerId || !state.players[targetPlayerId]) return null;
    let sacrifices: CardInstance[] = [];
    if (effect.sacrificeIds && effect.sacrificeIds.length > 0) {
      if (effect.sacrificeIds.length !== 4 || new Set(effect.sacrificeIds).size !== 4) return null;
      const found = effect.sacrificeIds
        .map(id => player.avatarZone.find(a => a.instanceId === id))
        .filter((a): a is CardInstance => Boolean(a));
      if (found.length !== 4) return null;
      sacrifices = found;
    } else {
      const superAirAvatars = player.avatarZone.filter(a => cardMatchesName(a, 'Super Air'));
      const seenNames = new Set<string>();
      const uniqueSuperAir = superAirAvatars.filter(a => {
        const effName = a.nameOverride ?? a.card.name;
        if (seenNames.has(effName)) return false;
        seenNames.add(effName);
        return true;
      });
      const cherdchai = uniqueSuperAir.find(a => cardMatchesName(a, 'คุณเชิดชัย'));
      const plane = uniqueSuperAir.find(a => a.instanceId !== cherdchai?.instanceId && cardMatchesName(a, 'เครื่องบิน'));
      const others = uniqueSuperAir.filter(a => a.instanceId !== cherdchai?.instanceId && a.instanceId !== plane?.instanceId).slice(0, 2);
      if (!cherdchai || !plane || others.length < 2) return null;
      sacrifices = [cherdchai, plane, ...others];
    }
    const sacNames = sacrifices.map(a => a.nameOverride ?? a.card.name);
    if (new Set(sacNames).size !== 4) return null;
    if (!sacrifices.some(a => cardMatchesName(a, 'คุณเชิดชัย')) || !sacrifices.some(a => cardMatchesName(a, 'เครื่องบิน'))) return null;
    if (!sacrifices.every(a => cardMatchesName(a, 'Super Air'))) return null;
    let next = state;
    for (const sac of sacrifices) {
      const moved = moveCardBetweenZones(next, {
        instanceId: sac.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(sac),
        effectMove: true,
        playerMandated: true
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    return defaultHandlers.declare_alternative_win({
      state: next,
      plan,
      effect: {
        kind: 'declare_alternative_win',
        winnerId: effect.playerId,
        reason: 'รหัสดำ (ฝ่ายตรงข้ามมี LIFE Card คว่ำ 2 ใบหรือต่ำกว่า)',
        condition: {
          kind: 'OPPONENT_FACEDOWN_LIFE_AT_MOST',
          targetPlayerId,
          maxFacedown: 2,
          fallbackFlipCount: 3
        }
      }
    });
  },
  guess_top_deck: ({ state, plan, effect }) => {
    if (effect.kind !== 'guess_top_deck') return null;
    const targetPlayer = state.players[effect.targetPlayerId];
    if (!targetPlayer) return null;
    // Edge-case 1: if opponent/target deck has 0 cards, fizzle cleanly without hanging a prompt.
    if (targetPlayer.deck.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'TOP_DECK_GUESS_FIZZLED',
            description: `${effect.sourceCardName ?? 'ประกาศทายท็อปเด็ค'}: Deck ของ ${targetPlayer.name} ไม่มีเหลือ (0 ใบ) — ความสามารถไม่ทำงาน`,
            actorId: plan.actorId
          }
        ]
      };
    }
    if (effect.declaredGuess) {
      return applyTopDeckGuessOutcome(state, {
        casterPlayerId: effect.casterPlayerId,
        targetPlayerId: effect.targetPlayerId,
        actorId: plan.actorId,
        sourceInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId,
        sourceCardName: effect.sourceCardName ?? 'Top-Deck Guess',
        onMatchEffects: effect.onMatchEffects,
        onMissEffects: effect.onMissEffects
      }, effect.declaredGuess);
    }
    if (
      state.pendingDeckChoice ||
      state.pendingHellChoice ||
      state.pendingModalChoice ||
      state.pendingTopDeckGuess ||
      state.pendingDeckSearchVerification ||
      state.pendingEndPhaseDiscardPlayerId ||
      state.reactionWindow
    ) {
      return null;
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const sourceCard = effect.sourceInstanceId
      ? findAnyCardInState(state, effect.sourceInstanceId)
      : plan.sourceInstanceId
        ? findAnyCardInState(state, plan.sourceInstanceId)
        : undefined;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingTopDeckGuess: {
        id: `${state.id}:${expectedRevision}:top-deck-guess:${effect.casterPlayerId}`,
        casterPlayerId: effect.casterPlayerId,
        targetPlayerId: effect.targetPlayerId,
        actorId: plan.actorId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId ? { sourceInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId } : {}),
        sourceCardName: effect.sourceCardName ?? sourceCard?.card.name ?? 'ประกาศประเภทของการ์ดใบบนสุด',
        allowedGuesses: ['Avatar', 'Magic', 'Construct'],
        scoutCount: effect.scoutCount ?? 1,
        onMatchEffects: effect.onMatchEffects,
        onMissEffects: effect.onMissEffects,
        ...(effect.cleanupMagicToHell ? { cleanupMagicToHell: true } : {}),
        expectedRevision
      }
    };
  },
  super_air_plane_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'super_air_plane_summon') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if ((player.summonedAvatarNamesThisTurn ?? []).some(name => !name.includes('Super Air'))) {
      return null;
    }
    if (getRemainingAvatarSlots(player) <= 0) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!sourceId) return null;
    const inMagic = player.magicZone.find(card => card.instanceId === sourceId);
    const inHand = !inMagic ? player.hand.find(card => card.instanceId === sourceId) : undefined;
    const source = inMagic ?? inHand;
    if (!source) return null;
    const originalCard = source.originalCardBeforeTransform ?? source.card;
    const transformedCard: Card = {
      ...originalCard,
      type: 'Avatar',
      subtype: null,
      symbol: 'หุ่นยนต์',
      cost: 5,
      gem: 0,
      gemColor: null,
      power: 5
    };
    const transformedInstance: CardInstance = {
      ...source,
      card: transformedCard,
      originalCardBeforeTransform: originalCard,
      isFaceUp: true,
      isRested: false,
      placedOnMagicZoneTurn: undefined
    };
    const staged: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          ...(inMagic
            ? { magicZone: player.magicZone.map(card => card.instanceId === source.instanceId ? transformedInstance : card) }
            : { hand: player.hand.map(card => card.instanceId === source.instanceId ? transformedInstance : card) })
        }
      }
    };
    const moved = moveCardBetweenZones(staged, {
      instanceId: source.instanceId,
      actorId: effect.playerId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return null;
    const updatedPlayer = moved.state.players[effect.playerId];
    if (!updatedPlayer) return null;
    return recomputeContinuousEffects({
      ...moved.state,
      players: {
        ...moved.state.players,
        [effect.playerId]: {
          ...updatedPlayer,
          superAirOnlySummonUntilTurn: moved.state.turnNumber
        }
      }
    });
  },
  cc03_019_mammoth_juti: ({ state, effect }) => {
    if (effect.kind !== 'cc03_019_mammoth_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const hellPlane = effect.banishHellPlaneId
      ? player.hell.find(card => card.instanceId === effect.banishHellPlaneId && card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'))
      : player.hell.find(card => card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'));
    if (!hellPlane) return state;
    const banished = moveCardBetweenZones(state, {
      instanceId: hellPlane.instanceId,
      actorId: effect.playerId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(hellPlane),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    let next = banished.state;
    const afterBanishPlayer = next.players[effect.playerId];
    if (!afterBanishPlayer) return null;
    const deckPlane = effect.deckPlaneId
      ? afterBanishPlayer.deck.find(card => card.instanceId === effect.deckPlaneId && card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'))
      : afterBanishPlayer.deck.find(card => card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'));
    if (deckPlane) {
      const searched = moveCardBetweenZones(next, {
        instanceId: deckPlane.instanceId,
        actorId: effect.playerId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!searched.ok) return null;
      next = searched.state;
    }
    const postPlayer = next.players[effect.playerId];
    if (!postPlayer) return null;
    const shuffledDeck = [...postPlayer.deck];
    const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.gameEvents?.length ?? 0}:cc03-019-juti:${hellPlane.instanceId}`);
    for (let i = shuffledDeck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [shuffledDeck[i], shuffledDeck[j]] = [shuffledDeck[j], shuffledDeck[i]];
    }
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          deck: shuffledDeck
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return appendGameEvents(next, [
      {
        type: 'DECK_SEARCHED',
        deckOwnerId: effect.playerId,
        actorId: effect.playerId,
        destination: 'hand',
        ...(deckPlane ? { instanceId: deckPlane.instanceId, found: true } : { found: false }),
        eventId: `${next.id}:${baseSeq}:cc03-019-search:${hellPlane.instanceId}`
      },
      {
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: shuffledDeck.length,
        eventId: `${next.id}:${baseSeq + 1}:cc03-019-shuffle:${hellPlane.instanceId}`
      }
    ]);
  },
  cc03_019_mammoth_last_words: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_019_mammoth_last_words') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const darkPlane = player.darkDimension.find(card => cardMatchesName(card, 'เครื่องบิน Super Air'));
    if (!darkPlane) return state;
    if (effect.returnToBottom === false) return state;
    if (effect.returnToBottom === true) {
      const moved = moveCardBetweenZones(state, {
        instanceId: darkPlane.instanceId,
        actorId: effect.playerId,
        destination: 'deck',
        destinationPlayerId: getOriginalOwnerId(darkPlane),
        deckPosition: 'bottom',
        effectMove: true,
        cause: 'EFFECT'
      });
      return moved.ok ? moved.state : null;
    }
    if (state.pendingModalChoice || state.pendingHellChoice || state.pendingDeckChoice || state.pendingTopDeckGuess) {
      return state;
    }
    const modalRev = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: modalRev,
      pendingModalChoice: {
        kind: 'CC03_019_LAST_WORDS',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId } : {}),
        sourceCardName: 'คุณแมมมอธ นักบิน Super Air',
        promptLabel: 'คำสั่งเสีย (คุณแมมมอธ): นำ "เครื่องบิน Super Air" 1 ใบจากมิติมืดกลับเข้าใต้ Deck หรือไม่?',
        options: [
          { index: 1, label: 'นำ "เครื่องบิน Super Air" 1 ใบจากมิติมืดกลับเข้าใต้ Deck', legal: true },
          { index: 2, label: 'ไม่ใช้ความสามารถ (คงไว้ในมิติมืด)', legal: true }
        ],
        expectedRevision: modalRev
      }
    };
  },
  cc03_020_tony_juti: ({ state, effect }) => {
    if (effect.kind !== 'cc03_020_tony_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const darkPlane = effect.darkPlaneId
      ? player.darkDimension.find(card => card.instanceId === effect.darkPlaneId && card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'))
      : player.darkDimension.find(card => card.card.type === 'Magic' && cardMatchesName(card, 'เครื่องบิน Super Air'));
    if (!darkPlane) return state;
    const moved = moveCardBetweenZones(state, {
      instanceId: darkPlane.instanceId,
      actorId: effect.playerId,
      destination: 'hand',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      cause: 'EFFECT'
    });
    return moved.ok ? moved.state : null;
  },
  cc03_044_bkk_moon: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_044_bkk_moon') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const plane = effect.planeInstanceId
      ? player.avatarZone.find(card => card.instanceId === effect.planeInstanceId && cardMatchesName(card, 'เครื่องบิน Super Air'))
      : player.avatarZone.find(card => cardMatchesName(card, 'เครื่องบิน Super Air'));
    if (!plane) return null;
    const oppTarget = findAvatar(state, effect.targetId);
    if (!oppTarget || oppTarget.playerId === effect.playerId) return null;
    const targetingCheck = preventTargeting(state, effect.playerId, oppTarget.avatar.instanceId);
    if (targetingCheck.prevented) return targetingCheck.state;

    // 1) Destroy 1 own "เครื่องบิน Super Air" on Avatar Zone (auto-reverts to Magic in Hell).
    const destroyedPlane = moveCardBetweenZones(state, {
      instanceId: plane.instanceId,
      actorId: effect.playerId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(plane),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!destroyedPlane.ok) return null;
    let next = destroyedPlane.state;

    // 2) Put the selected opponent Avatar on top of its original owner's Deck.
    const bouncedToDeck = moveCardBetweenZones(next, {
      instanceId: oppTarget.avatar.instanceId,
      actorId: effect.playerId,
      destination: 'deck',
      destinationPlayerId: getOriginalOwnerId(oppTarget.avatar),
      deckPosition: 'top',
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!bouncedToDeck.ok) return null;
    next = bouncedToDeck.state;

    // 3) Optional: summon 1 Avatar "Super Air" from own Hand to Avatar Zone.
    const updatedPlayer = next.players[effect.playerId];
    if (!updatedPlayer || getRemainingAvatarSlots(updatedPlayer) <= 0) return next;
    const eligibleHandAvatars = updatedPlayer.hand.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'Super Air') &&
      validateAvatarSummonRules(next, effect.playerId, card, { fromZone: 'hand' }) === null
    );
    if (eligibleHandAvatars.length === 0) return next;

    if (effect.handSummonId) {
      const chosen = eligibleHandAvatars.find(card => card.instanceId === effect.handSummonId);
      if (!chosen) return null;
      const summoned = moveCardBetweenZones(next, {
        instanceId: chosen.instanceId,
        actorId: effect.playerId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      return summoned.ok ? summoned.state : null;
    }

    if (next.pendingModalChoice || next.pendingHellChoice || next.pendingDeckChoice || next.pendingTopDeckGuess) {
      return next;
    }
    const modalRev = (next.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = eligibleHandAvatars.map((card, index) => {
      const optionIndex = index + 1;
      optionCardIds[optionIndex] = card.instanceId;
      return {
        index: optionIndex,
        label: `อัญเชิญ "${card.card.name}" (Cost ${card.card.cost}, POWER ${card.card.power}) ลง Avatar Zone`,
        legal: true
      };
    });
    options.push({
      index: eligibleHandAvatars.length + 1,
      label: 'ไม่อัญเชิญ',
      legal: true
    });
    return {
      ...next,
      stateRevision: modalRev,
      pendingModalChoice: {
        kind: 'CC03_044_HAND_SUMMON',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId } : {}),
        sourceCardName: 'กรุงเทพ - ดวงจันทร์',
        promptLabel: 'กรุงเทพ - ดวงจันทร์: เลือกอัญเชิญ Avatar "Super Air" จากบนมือ 1 ใบลง Avatar Zone หรือไม่?',
        options,
        optionCardIds,
        expectedRevision: modalRev
      }
    };
  },
  bt10_038_attack_banish_top2: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_038_attack_banish_top2') return null;
    if (countDistinctNamedAvatarsInHell(state, effect.playerId, 'แบงค์') < 4) return state;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (sourceId) {
      const sourceAvatar = findAvatar(state, sourceId)?.avatar;
      if (sourceAvatar && isCardAbilitiesBlanked(sourceAvatar, state.turnNumber)) return state;
    }
    const targetPlayerId = effect.targetPlayerId ??
      state.battleContext?.targetPlayerId ??
      state.playerOrder.find(id => id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    if (!targetPlayerId) return state;
    const targetPlayer = state.players[targetPlayerId];
    if (!targetPlayer) return state;
    const toBanish = targetPlayer.deck.slice(0, 2);
    if (toBanish.length === 0) return state;
    let next = state;
    for (const card of toBanish) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'darkDimension',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }
    if (next.players[targetPlayerId].deck.length === 0) {
      const baseSeq = next.gameEvents?.length ?? 0;
      next = appendGameEvents(next, [{
        type: 'PLAYER_DECKED_OUT',
        playerId: targetPlayerId,
        eventId: `${next.id}:${baseSeq}:bt10-038-deckout:${targetPlayerId}`
      }]);
      if (next.mode === 'DUEL' && !next.winnerId) {
        const oppId = next.playerOrder.find(id => id !== targetPlayerId);
        if (oppId) next = { ...next, winnerId: oppId };
      }
    }
    return recomputeContinuousEffects(next);
  },
  bt06_022_hell_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt06_022_hell_summon') return null;
    const player = state.players[effect.playerId];
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!player || !sourceId) return null;
    const sourceCard = player.hell.find(card => card.instanceId === sourceId && card.card.type === 'Avatar');
    if (!sourceCard) return null;
    const sacIds = effect.sacrificeIds && effect.sacrificeIds.length > 0
      ? effect.sacrificeIds
      : player.avatarZone.filter(card => cardMatchesName(card, 'แบงค์', false)).slice(0, 4).map(card => card.instanceId);
    if (sacIds.length !== 4 || new Set(sacIds).size !== 4) return null;
    let next = state;
    for (const sacId of sacIds) {
      const sacCard = next.players[effect.playerId]?.avatarZone.find(card =>
        card.instanceId === sacId && cardMatchesName(card, 'แบงค์', false)
      );
      if (!sacCard) return null;
      const movedSac = moveCardBetweenZones(next, {
        instanceId: sacCard.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(sacCard),
        effectMove: true,
        playerMandated: true,
        cause: 'EFFECT'
      });
      if (!movedSac.ok) return null;
      next = movedSac.state;
    }
    if (getRemainingAvatarSlots(next.players[effect.playerId]) <= 0) return null;
    if (validateAvatarSummonRules(next, effect.playerId, sourceCard, { fromZone: 'hell' }) !== null) return null;
    const summoned = moveCardBetweenZones(next, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const updatedOwner = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...updatedOwner,
          avatarZone: updatedOwner.avatarZone.map(item =>
            item.instanceId === sourceCard.instanceId
              ? { ...item, isFaceUp: true, isRested: false, layerModifiers: [] }
              : item
          )
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [{
      type: 'AVATAR_SUMMONED',
      instanceId: sourceCard.instanceId,
      playerId: effect.playerId,
      eventId: `${next.id}:${baseSeq}:bt06-022-hell-summon:${sourceCard.instanceId}`
    }]));
  },
  cc02_002_hell_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc02_002_hell_summon') return null;
    const player = state.players[effect.playerId];
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!player || !sourceId || getRemainingAvatarSlots(player) <= 0) return null;
    const sourceCard = player.hell.find(card => card.instanceId === sourceId && card.card.type === 'Avatar');
    if (!sourceCard) return null;
    const sourceName = sourceCard.nameOverride ?? sourceCard.card.name;
    if (player.avatarZone.some(card => (card.nameOverride ?? card.card.name) === sourceName)) return null;
    if (validateAvatarSummonRules(state, effect.playerId, sourceCard, { fromZone: 'hell' }) !== null) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    const summoned = moveCardBetweenZones(discarded.state, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    let next = summoned.state;
    const updatedOwner = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...updatedOwner,
          avatarZone: updatedOwner.avatarZone.map(item =>
            item.instanceId === sourceCard.instanceId
              ? { ...item, isFaceUp: true, isRested: false, layerModifiers: [] }
              : item
          )
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [{
      type: 'AVATAR_SUMMONED',
      instanceId: sourceCard.instanceId,
      playerId: effect.playerId,
      eventId: `${next.id}:${baseSeq}:cc02-002-hell-summon:${sourceCard.instanceId}`
    }]));
  },
  prmo_114_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_114_hand_summon') return null;
    const player = state.players[effect.playerId];
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!player || !sourceId || getRemainingAvatarSlots(player) <= 0) return null;
    const sourceCard = player.hand.find(card => card.instanceId === sourceId && card.card.type === 'Avatar');
    if (!sourceCard) return null;
    if (validateAvatarSummonRules(state, effect.playerId, sourceCard, { fromZone: 'hand', viaSourceCardId: sourceCard.instanceId }) !== null) {
      return null;
    }
    if (effect.costInstanceIds.length === 0 || new Set(effect.costInstanceIds).size !== effect.costInstanceIds.length) {
      return null;
    }
    if (effect.costInstanceIds.includes(sourceCard.instanceId)) return null;
    let totalGem = 0;
    for (const costId of effect.costInstanceIds) {
      const card = player.hand.find(item => item.instanceId === costId);
      if (!card || (card.card.gem ?? 0) <= 0) return null;
      totalGem += card.card.gem ?? 0;
    }
    if (totalGem !== 3) return null;
    let next = state;
    for (const costId of effect.costInstanceIds) {
      const card = next.players[effect.playerId]?.hand.find(item => item.instanceId === costId);
      if (!card) return null;
      const movedCost = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!movedCost.ok) return null;
      next = movedCost.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const updatedOwner = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...updatedOwner,
          avatarZone: updatedOwner.avatarZone.map(item =>
            item.instanceId === sourceCard.instanceId
              ? {
                  ...item,
                  isFaceUp: true,
                  isRested: false,
                  layerModifiers: [],
                  basePowerMod: 3 - sourceCard.card.power
                }
              : item
          )
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [{
      type: 'AVATAR_SUMMONED',
      instanceId: sourceCard.instanceId,
      playerId: effect.playerId,
      eventId: `${next.id}:${baseSeq}:prmo-114-hand-summon:${sourceCard.instanceId}`
    }]));
  },
  bt06_023_sac_mill_summon_bank: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt06_023_sac_mill_summon_bank') return null;
    const player = state.players[effect.playerId];
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!player || !sourceId) return null;
    const sourceCard = player.avatarZone.find(card => card.instanceId === sourceId);
    if (!sourceCard) return null;
    const sacrificed = moveCardBetweenZones(state, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(sourceCard),
      effectMove: true,
      playerMandated: true,
      cause: 'EFFECT'
    });
    if (!sacrificed.ok) return null;
    const milled = executeMillWithHooks(sacrificed.state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 3,
      sourceCardName: sourceCard.card.name
    });
    if (!milled) return null;
    let next = milled;
    if (next.winnerId) return recomputeContinuousEffects(next);
    const updatedOwner = next.players[effect.playerId];
    if (!updatedOwner) return null;
    const eligible = getRemainingAvatarSlots(updatedOwner) > 0
      ? updatedOwner.deck.filter(card =>
          card.card.type === 'Avatar' &&
          cardMatchesName(card, 'แบงค์', false) &&
          !card.card.isOnlyOne &&
          validateAvatarSummonRules(next, effect.playerId, card, { fromZone: 'deck' }) === null
        )
      : [];
    if (eligible.length === 0) {
      const deck = [...updatedOwner.deck];
      const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt06-023-shuffle-none`);
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      const baseSeq = next.gameEvents?.length ?? 0;
      return recomputeContinuousEffects(appendGameEvents({
        ...next,
        players: { ...next.players, [effect.playerId]: { ...updatedOwner, deck } }
      }, [
        { type: 'DECK_SEARCHED', deckOwnerId: effect.playerId, actorId: plan.actorId, destination: 'avatarZone', found: false, eventId: `${next.id}:${baseSeq}:bt06-023-none` },
        { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length, eventId: `${next.id}:${baseSeq + 1}:bt06-023-shuffle-none` }
      ]));
    }
    if (!effect.preferredSummonId && eligible.length > 1 && !next.pendingDeckChoice && !next.pendingModalChoice && !next.pendingHellChoice) {
      const expectedRevision = (next.stateRevision ?? 0) + 1;
      return recomputeContinuousEffects({
        ...next,
        stateRevision: expectedRevision,
        pendingDeckChoice: {
          kind: 'SEARCH',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: plan.actorId,
          candidateInstanceIds: eligible.map(card => card.instanceId),
          minSelect: 1,
          maxSelect: 1,
          destination: 'avatarZone',
          unselectedDeckPosition: 'shuffle',
          scoutSourceName: sourceCard.card.name,
          expectedRevision
        }
      });
    }
    const chosen = effect.preferredSummonId
      ? eligible.find(card => card.instanceId === effect.preferredSummonId)
      : eligible[0];
    if (!chosen) return null;
    const summoned = moveCardBetweenZones(next, {
      instanceId: chosen.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const postOwner = next.players[effect.playerId];
    const deck = [...postOwner.deck];
    const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt06-023-shuffle:${chosen.instanceId}`);
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postOwner,
          deck,
          avatarZone: postOwner.avatarZone.map(item =>
            item.instanceId === chosen.instanceId
              ? {
                  ...item,
                  isFaceUp: true,
                  isRested: false,
                  layerModifiers: [],
                  ...(sourceCard.card.name !== item.card.name ? { summonedByCardName: sourceCard.card.name } : {})
                }
              : item
          )
        }
      }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [
      { type: 'AVATAR_SUMMONED', instanceId: chosen.instanceId, playerId: effect.playerId, eventId: `${next.id}:${baseSeq}:bt06-023-summon:${chosen.instanceId}` },
      { type: 'DECK_SEARCHED', deckOwnerId: effect.playerId, actorId: plan.actorId, destination: 'avatarZone', found: true, eventId: `${next.id}:${baseSeq + 1}:bt06-023-search:${chosen.instanceId}` },
      { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length, eventId: `${next.id}:${baseSeq + 2}:bt06-023-shuffle:${chosen.instanceId}` }
    ]));
  },
  bt10_021_modal_search: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_021_modal_search') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    let next = discarded.state;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const sourceCard = sourceId ? findAnyCardInState(next, sourceId) : undefined;
    if (effect.mode === 1 || effect.mode === 2) {
      const excludeOnlyOne = effect.mode === 1;
      const destination = effect.mode === 1 ? 'hand' as const : 'hell' as const;
      const curPlayer = next.players[effect.playerId];
      const matches = curPlayer.deck.filter(card =>
        card.card.type === 'Avatar' &&
        cardMatchesName(card, 'แบงค์', false) &&
        (!excludeOnlyOne || !card.card.isOnlyOne)
      );
      if (matches.length > 0) {
        const chosen = effect.deckTargetId
          ? matches.find(card => card.instanceId === effect.deckTargetId)
          : matches[0];
        if (!chosen) return null;
        const moved = moveCardBetweenZones(next, {
          instanceId: chosen.instanceId,
          actorId: plan.actorId,
          destination,
          destinationPlayerId: getOriginalOwnerId(chosen),
          effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
      const postPlayer = next.players[effect.playerId];
      const deck = [...postPlayer.deck];
      const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt10-021-mode:${effect.mode}`);
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      const baseSeq = next.gameEvents?.length ?? 0;
      return recomputeContinuousEffects(appendGameEvents({
        ...next,
        players: { ...next.players, [effect.playerId]: { ...postPlayer, deck } }
      }, [
        { type: 'DECK_SEARCHED', deckOwnerId: effect.playerId, actorId: plan.actorId, destination, found: matches.length > 0, eventId: `${next.id}:${baseSeq}:bt10-021-search:${effect.mode}` },
        { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length, eventId: `${next.id}:${baseSeq + 1}:bt10-021-shuffle:${effect.mode}` }
      ]));
    }
    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return {
      ...next,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT10_021_CHOICE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        ...(sourceId ? { sourceCardInstanceId: sourceId } : {}),
        sourceCardName: sourceCard?.card.name ?? 'แบงค์ พิชญะ',
        promptLabel: 'เลือกปฏิบัติ : เลือกความสามารถ 1 ข้อ',
        options: [
          { index: 1, label: '1) เลือก Avatar "แบงค์" 1 ใบ ที่ไม่ใช่ {only} จาก Deck เรา และนำขึ้นมือ', legal: true },
          { index: 2, label: '2) ส่ง Avatar "แบงค์" 1 ใบ จาก Deck เรา ลงนรก', legal: true }
        ],
        expectedRevision
      }
    };
  },
  bt07_058_bank_portal: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt07_058_bank_portal') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (!player.avatarZone.some(card => cardMatchesName(card, 'แบงค์', false))) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const inMagicZone = Boolean(sourceId && player.magicZone.some(card => card.instanceId === sourceId));
    const topCards = player.deck.slice(0, 5);
    if (topCards.length === 0) {
      return inMagicZone && sourceId ? cleanupResolvingMagicToHell(state, plan.actorId, sourceId) : state;
    }
    const bankCandidates = topCards.filter(card => card.card.type === 'Avatar' && cardMatchesName(card, 'แบงค์', false));
    const baseSeq = state.gameEvents?.length ?? 0;
    const scoutEvent = {
      type: 'DECK_SCOUTED' as const,
      deckOwnerId: effect.playerId,
      viewerId: plan.actorId,
      cardInstanceIds: topCards.map(card => card.instanceId),
      eventId: `${state.id}:${baseSeq}:bt07-058-scout:${topCards.map(c => c.instanceId).join(',')}`
    };
    if (bankCandidates.length === 0) {
      const deck = [...player.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:bt07-058-none`);
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      let next = appendGameEvents({
        ...state,
        players: { ...state.players, [effect.playerId]: { ...player, deck } }
      }, [
        scoutEvent,
        { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length, eventId: `${state.id}:${baseSeq + 1}:bt07-058-shuffle-none` }
      ]);
      if (inMagicZone && sourceId) {
        next = cleanupResolvingMagicToHell(next, plan.actorId, sourceId);
      }
      return next;
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return appendGameEvents({
      ...state,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SCOUT',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: topCards.map(card => card.instanceId),
        selectableInstanceIds: bankCandidates.map(card => card.instanceId),
        minSelect: bankCandidates.length >= 2 ? 1 : 0,
        maxSelect: 1,
        destination: 'hand',
        unselectedDeckPosition: 'top',
        scoutSourceName: 'แบงค์ Portal (ขั้น 1/2: เลือก Avatar "แบงค์" 1 ใบนำขึ้นมือ)',
        expectedRevision
      },
      pendingChoiceContinuation: {
        kind: 'BT07_058_STEP2_HELL',
        actorId: plan.actorId,
        playerId: effect.playerId,
        remainingCandidateIds: topCards.map(card => card.instanceId),
        ...(sourceId ? { sourceCardInstanceId: sourceId } : {}),
        ...(inMagicZone ? { cleanupMagicToHell: true } : {})
      }
    }, [scoutEvent]);
  },
  bt12_056_discard_all_draw: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_056_discard_all_draw') return null;
    if (state.turnNumber <= 1) return null;
    let next = state;
    const discardedCounts: Record<string, number> = {};
    for (const playerId of next.playerOrder) {
      const hand = [...(next.players[playerId]?.hand ?? [])];
      discardedCounts[playerId] = hand.length;
      for (const card of hand) {
        const moved = moveCardBetweenZones(next, {
          instanceId: card.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(card),
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
    }
    for (const playerId of next.playerOrder) {
      const count = discardedCounts[playerId] ?? 0;
      for (let idx = 0; idx < count; idx += 1) {
        const player = next.players[playerId];
        const drawTarget = player?.deck.find(card => card.card.type !== 'Life');
        if (!player || !drawTarget) {
          const baseSeq = next.gameEvents?.length ?? 0;
          next = appendGameEvents(next, [{
            type: 'PLAYER_DECKED_OUT',
            playerId,
            eventId: `${next.id}:${baseSeq}:bt12-056-deckout:${playerId}`
          }]);
          if (next.mode === 'DUEL' && !next.winnerId) {
            const oppId = next.playerOrder.find(id => id !== playerId);
            if (oppId) next = { ...next, winnerId: oppId };
          }
          break;
        }
        const moved = moveCardBetweenZones(next, {
          instanceId: drawTarget.instanceId,
          actorId: plan.actorId,
          destination: 'hand',
          destinationPlayerId: playerId,
          effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
        const postPlayer = next.players[playerId];
        next = {
          ...next,
          players: {
            ...next.players,
            [playerId]: {
              ...postPlayer,
              hand: postPlayer.hand.map(item =>
                item.instanceId === drawTarget.instanceId ? { ...item, isFaceUp: true, isRested: false } : item
              )
            }
          }
        };
        const baseSeq = next.gameEvents?.length ?? 0;
        next = appendGameEvents(next, [{
          type: 'CARD_DRAWN',
          playerId,
          actorId: plan.actorId,
          instanceId: drawTarget.instanceId,
          eventId: `${next.id}:${baseSeq}:bt12-056-draw:${playerId}:${drawTarget.instanceId}`
        }]);
        if (next.players[playerId].deck.length === 0) {
          next = appendGameEvents(next, [{
            type: 'PLAYER_DECKED_OUT',
            playerId,
            eventId: `${next.id}:${baseSeq + 1}:bt12-056-deckout:${playerId}`
          }]);
          if (next.mode === 'DUEL' && !next.winnerId) {
            const oppId = next.playerOrder.find(id => id !== playerId);
            if (oppId) next = { ...next, winnerId: oppId };
          }
          break;
        }
      }
    }
    return recomputeContinuousEffects(next);
  },
  sl02_003_attack_discard: ({ state, plan, effect }) => {
    if (effect.kind !== 'sl02_003_attack_discard') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (sourceId) {
      const sourceAvatar = findAvatar(state, sourceId)?.avatar;
      if (sourceAvatar && isCardAbilitiesBlanked(sourceAvatar, state.turnNumber)) return state;
    }
    const hasGiftInHell = player.hell.some(card => cardMatchesName(card, 'ของขวัญที่เมียทิ้งไว้ให้', false));
    if (!hasGiftInHell) return state;
    const targetPlayerId = effect.targetPlayerId ??
      state.battleContext?.targetPlayerId ??
      state.playerOrder.find(id => id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    if (!targetPlayerId) return state;
    const opp = state.players[targetPlayerId];
    if (!opp || opp.hand.length === 0) return state;
    const rand = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:sl02-003:${targetPlayerId}`);
    const chosen = opp.hand[Math.floor(rand() * opp.hand.length)];
    if (!chosen) return state;
    const moved = moveCardBetweenZones(state, {
      instanceId: chosen.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(chosen),
      effectMove: true,
      cause: 'EFFECT'
    });
    return moved.ok ? recomputeContinuousEffects(moved.state) : null;
  },
  cc02_035_ecycle: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc02_035_ecycle') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!discarded.ok) return null;
    let next = discarded.state;
    const postOwner = next.players[effect.playerId];
    const hellCandidates = postOwner.hell.filter(card => card.card.type !== 'Life');
    if (hellCandidates.length === 0) return next;
    if (!effect.hellTargetId && hellCandidates.length > 1) {
      const expectedRevision = (next.stateRevision ?? 0) + 1;
      return {
        ...next,
        stateRevision: expectedRevision,
        pendingHellChoice: {
          effectKind: 'recover_from_hell',
          playerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: plan.actorId,
          candidateInstanceIds: hellCandidates.map(card => card.instanceId),
          minSelect: 1,
          maxSelect: 1,
          cardType: 'ANY',
          destination: 'deck_bottom',
          expectedRevision
        },
        pendingChoiceContinuation: {
          kind: 'CC02_035_DRAW',
          actorId: plan.actorId,
          playerId: effect.playerId,
          count: 1
        }
      };
    }
    const chosenHell = effect.hellTargetId
      ? hellCandidates.find(card => card.instanceId === effect.hellTargetId)
      : hellCandidates[0];
    if (!chosenHell) return null;
    const returned = moveCardBetweenZones(next, {
      instanceId: chosenHell.instanceId,
      actorId: plan.actorId,
      destination: 'deck',
      destinationPlayerId: getOriginalOwnerId(chosenHell),
      deckPosition: 'bottom',
      effectMove: true
    });
    if (!returned.ok) return null;
    next = returned.state;
    const ownerAfterReturn = next.players[getOriginalOwnerId(chosenHell)];
    next = {
      ...next,
      players: {
        ...next.players,
        [ownerAfterReturn.id]: {
          ...ownerAfterReturn,
          deck: ownerAfterReturn.deck.map(item => item.instanceId === chosenHell.instanceId ? { ...item, isFaceUp: false } : item)
        }
      }
    };
    const drawPool = next.players[effect.playerId]?.deck.filter(card => card.card.type !== 'Life') ?? [];
    const drawTarget = drawPool[0];
    if (drawTarget) {
      const drawn = moveCardBetweenZones(next, {
        instanceId: drawTarget.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!drawn.ok) return null;
      next = drawn.state;
      const pAfterDraw = next.players[effect.playerId];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...pAfterDraw,
            hand: pAfterDraw.hand.map(item => item.instanceId === drawTarget.instanceId ? { ...item, isFaceUp: true, isRested: false } : item)
          }
        }
      };
      const baseSeq = next.gameEvents?.length ?? 0;
      next = appendGameEvents(next, [{
        type: 'CARD_DRAWN',
        playerId: effect.playerId,
        actorId: plan.actorId,
        instanceId: drawTarget.instanceId,
        eventId: `${next.id}:${baseSeq}:cc02-035-draw:${drawTarget.instanceId}`
      }]);
      if (next.players[effect.playerId].deck.length === 0) {
        next = appendGameEvents(next, [{
          type: 'PLAYER_DECKED_OUT',
          playerId: effect.playerId,
          eventId: `${next.id}:${baseSeq + 1}:cc02-035-deckout:${effect.playerId}`
        }]);
        if (next.mode === 'DUEL' && !next.winnerId) {
          const oppId = next.playerOrder.find(id => id !== effect.playerId);
          if (oppId) next = { ...next, winnerId: oppId };
        }
      }
    }
    return recomputeContinuousEffects(next);
  },
  bt12_017_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_017_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const hasOtherHero = player.avatarZone.some(avatar =>
      avatar.instanceId !== sourceId && cardMatchesName(avatar, 'ปาร์ตี้ผู้กล้า', false)
    );
    if (!hasOtherHero) return state;
    const rand = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:bt12-017:${sourceId ?? effect.playerId}`);
    const roll = effect.forcedRoll !== undefined ? effect.forcedRoll : Math.floor(rand() * 6) + 1;
    let next = state;
    const oppId = next.playerOrder.find(id => id !== effect.playerId && !(next.eliminatedPlayerIds ?? []).includes(id));
    if (roll % 2 === 0) {
      const opp = oppId ? next.players[oppId] : undefined;
      if (opp && opp.hand.length > 0) {
        const discardTarget = opp.hand[Math.floor(rand() * opp.hand.length)];
        const moved = moveCardBetweenZones(next, {
          instanceId: discardTarget.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(discardTarget),
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      } else {
        const drawTarget = next.players[effect.playerId]?.deck.find(card => card.card.type !== 'Life');
        if (drawTarget) {
          const moved = moveCardBetweenZones(next, {
            instanceId: drawTarget.instanceId,
            actorId: plan.actorId,
            destination: 'hand',
            destinationPlayerId: effect.playerId,
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
          const postPlayer = next.players[effect.playerId];
          next = {
            ...next,
            players: {
              ...next.players,
              [effect.playerId]: {
                ...postPlayer,
                hand: postPlayer.hand.map(item => item.instanceId === drawTarget.instanceId ? { ...item, isFaceUp: true, isRested: false } : item)
              }
            }
          };
          const baseSeq = next.gameEvents?.length ?? 0;
          next = appendGameEvents(next, [{
            type: 'CARD_DRAWN',
            playerId: effect.playerId,
            actorId: plan.actorId,
            instanceId: drawTarget.instanceId,
            eventId: `${next.id}:${baseSeq}:bt12-017-draw:${drawTarget.instanceId}`
          }]);
          if (next.players[effect.playerId].deck.length === 0) {
            next = appendGameEvents(next, [{
              type: 'PLAYER_DECKED_OUT',
              playerId: effect.playerId,
              eventId: `${next.id}:${baseSeq + 1}:bt12-017-deckout:${effect.playerId}`
            }]);
            if (next.mode === 'DUEL' && !next.winnerId && oppId) {
              next = { ...next, winnerId: oppId };
            }
          }
        }
      }
      return recomputeContinuousEffects(next);
    }
    const opp = oppId ? next.players[oppId] : undefined;
    if (opp && opp.avatarZone.length > 0) {
      const target = (effect.targetAvatarId ? opp.avatarZone.find(a => a.instanceId === effect.targetAvatarId) : undefined) ?? opp.avatarZone[0];
      if (!target) return null;
      const targeting = preventTargeting(next, plan.actorId, target.instanceId, plan.sourceCardType);
      if (targeting.prevented) return targeting.state;
      next = {
        ...next,
        players: {
          ...next.players,
          [opp.id]: {
            ...opp,
            avatarZone: opp.avatarZone.map(av => av.instanceId === target.instanceId
              ? {
                  ...av,
                  layerModifiers: [
                    ...av.layerModifiers,
                    { layer: 1 as const, powerMod: -1, sourceCardId: sourceId ?? 'bt12-017' }
                  ]
                }
              : av)
          }
        }
      };
      return recomputeContinuousEffects(next);
    }
    const ownHeroes = next.players[effect.playerId]?.avatarZone.filter(av => cardMatchesName(av, 'ปาร์ตี้ผู้กล้า', false)) ?? [];
    const buffTarget = (effect.targetAvatarId ? ownHeroes.find(a => a.instanceId === effect.targetAvatarId) : undefined) ?? ownHeroes[0];
    if (buffTarget) {
      const curOwner = next.players[effect.playerId];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...curOwner,
            avatarZone: curOwner.avatarZone.map(av => av.instanceId === buffTarget.instanceId
              ? {
                  ...av,
                  layerModifiers: [
                    ...av.layerModifiers,
                    { layer: 1 as const, powerMod: 1, sourceCardId: sourceId ?? 'bt12-017' }
                  ]
                }
              : av)
          }
        }
      };
    }
    return recomputeContinuousEffects(next);
  },
  bt12_016_hitter_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_016_hitter_summon') return null;
    const player = state.players[effect.playerId];
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    if (!player || !sourceId) return null;
    const sourceCard = player.avatarZone.find(card => card.instanceId === sourceId);
    if (!sourceCard) return null;
    if (player.avatarZone.some(card => cardMatchesName(card, 'ฮิมไลน์', false))) return null;
    if (player.darkDimension.some(card => normalizeCardNameText(card.nameOverride ?? card.card.name).includes(normalizeCardNameText('ฮิตเตอร์ นักบวชแห่งปาร์ตี้ผู้กล้า')))) {
      return null;
    }
    const hellHimlein = effect.hellHimleinId
      ? player.hell.find(card => card.instanceId === effect.hellHimleinId && card.card.type === 'Avatar' && cardMatchesName(card, 'ฮิมไลน์', false))
      : player.hell.find(card => card.card.type === 'Avatar' && cardMatchesName(card, 'ฮิมไลน์', false));
    if (!hellHimlein) return null;
    const banished = moveCardBetweenZones(state, {
      instanceId: sourceCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(sourceCard),
      effectMove: true,
      playerMandated: true,
      cause: 'EFFECT'
    });
    if (!banished.ok) return null;
    let next = banished.state;
    if (getRemainingAvatarSlots(next.players[effect.playerId]) <= 0) return null;
    if (validateAvatarSummonRules(next, effect.playerId, hellHimlein, { fromZone: 'hell' }) !== null) return null;
    const summoned = moveCardBetweenZones(next, {
      instanceId: hellHimlein.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const postOwner = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postOwner,
          avatarZone: postOwner.avatarZone.map(item =>
            item.instanceId === hellHimlein.instanceId
              ? { ...item, isFaceUp: true, isRested: false, layerModifiers: [] }
              : item
          )
        }
      }
    };
    const summonedHimlein = next.players[effect.playerId].avatarZone.find(item => item.instanceId === hellHimlein.instanceId);
    const treasureCandidates = next.players[effect.playerId].deck.filter(card =>
      card.card.type === 'Magic' &&
      card.card.subtype === 'Modification' &&
      cardMatchesName(card, 'สมบัติศักดิ์สิทธิ์', false) &&
      !validateSacredTreasureControlLimit(next, effect.playerId, card) &&
      summonedHimlein &&
      checkModificationEquip(card.card, summonedHimlein.card, summonedHimlein, effect.playerId).legal
    );
    const chosenTreasure = effect.deckTreasureId
      ? treasureCandidates.find(c => c.instanceId === effect.deckTreasureId)
      : treasureCandidates[0];
    if (chosenTreasure && summonedHimlein) {
      const equipOwner = next.players[effect.playerId];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...equipOwner,
            deck: equipOwner.deck.filter(c => c.instanceId !== chosenTreasure.instanceId),
            avatarZone: equipOwner.avatarZone.map(av =>
              av.instanceId === summonedHimlein.instanceId
                ? {
                    ...av,
                    attachedInstances: [
                      ...av.attachedInstances,
                      { ...chosenTreasure, controllerId: effect.playerId, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }
                    ]
                  }
                : av
            )
          }
        }
      };
    }
    const deckOwner = next.players[effect.playerId];
    const deck = [...deckOwner.deck];
    const rand = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt12-016-shuffle`);
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    next = {
      ...next,
      players: { ...next.players, [effect.playerId]: { ...deckOwner, deck } }
    };
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(next, [
      { type: 'AVATAR_SUMMONED', instanceId: hellHimlein.instanceId, playerId: effect.playerId, eventId: `${next.id}:${baseSeq}:bt12-016-summon:${hellHimlein.instanceId}` },
      { type: 'DECK_SHUFFLED', playerId: effect.playerId, cardCount: deck.length, eventId: `${next.id}:${baseSeq + 1}:bt12-016-shuffle` }
    ]));
  },
  bt12_065_himlein_redirect: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_065_himlein_redirect') return null;
    const battle = state.battleContext;
    const player = state.players[effect.playerId];
    if (!battle || battle.targetType !== 'AVATAR' || !player) return null;
    const himlein = player.avatarZone.find(av =>
      av.instanceId === effect.targetId && cardMatchesName(av, 'ฮิมไลน์', false)
    );
    if (!himlein) return null;
    let next: GameState = {
      ...state,
      battleContext: {
        ...battle,
        targetType: 'AVATAR',
        targetPlayerId: effect.playerId,
        targetInstanceId: himlein.instanceId
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `ถ้าเป็นฮิมไลน์ก็คงทำแบบนี้: เปลี่ยนเป้าหมายการโจมตีมาที่ "${himlein.nameOverride ?? himlein.card.name}" แทน`,
          actorId: plan.actorId
        }
      ]
    };
    if (combatEngagementTriggerApplier) {
      next = combatEngagementTriggerApplier(next);
    }
    return recomputeContinuousEffects(next);
  },
  bt09_032_wendigo_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_032_wendigo_hand_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const wendigo = player.hand.find(card => card.instanceId === effect.sourceInstanceId && card.card.type === 'Avatar');
    if (!wendigo) return null;
    if (validateAvatarSummonRules(state, effect.playerId, wendigo, { fromZone: 'hand', viaSourceCardId: wendigo.instanceId }) !== null) {
      return null;
    }
    const triggerActorId = state.reactionWindow?.trigger.type === 'AVATAR_SUMMONED' && state.reactionWindow.trigger.actorId !== effect.playerId
      ? state.reactionWindow.trigger.actorId
      : undefined;
    const qualifyingOpponentId = triggerActorId && (state.players[triggerActorId]?.summonedAvatarNamesThisTurn?.length ?? 0) >= 3
      ? triggerActorId
      : state.playerOrder.find(pid =>
          pid !== effect.playerId && (state.players[pid]?.summonedAvatarNamesThisTurn?.length ?? 0) >= 3
        );
    if (!qualifyingOpponentId) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: wendigo.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      paidCost: false
    });
    if (!moved.ok) return null;
    const updatedPlayer = moved.state.players[effect.playerId];
    let next: GameState = recomputeContinuousEffects({
      ...moved.state,
      players: {
        ...moved.state.players,
        [effect.playerId]: {
          ...updatedPlayer,
          avatarZone: updatedPlayer.avatarZone.map(card =>
            card.instanceId === wendigo.instanceId ? { ...card, isFaceUp: true, isRested: false } : card
          )
        }
      },
      eventLog: [
        ...moved.state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${wendigo.card.name}: อัญเชิญจากบนมือลง Avatar Zone ของ ${updatedPlayer.name} (ฝ่ายตรงข้ามอัญเชิญ Avatar ใบที่ 3+ ในเทิร์นนี้)`,
          actorId: plan.actorId
        }
      ]
    });
    // When activated inside an open AVATAR_SUMMONED Reaction Window, refresh priority so
    // the opponent can respond or pass to resolve Wendigo's newly queued automatic wipe trigger.
    if (next.reactionWindow && (next.reactionWindow.chain?.length ?? 0) > 0) {
      const idx = next.playerOrder.indexOf(effect.playerId);
      const priorityOrder = [...next.playerOrder.slice(idx + 1), ...next.playerOrder.slice(0, idx + 1)];
      next = {
        ...next,
        reactionWindow: {
          ...next.reactionWindow,
          trigger: {
            type: 'ABILITY_USED',
            actorId: effect.playerId,
            sourceCardName: wendigo.card.name,
            sourceInstanceId: wendigo.instanceId
          },
          priorityOrder,
          priorityPlayerId: priorityOrder[0],
          passedPlayerIds: [],
          revision: (next.reactionWindow.revision ?? 0) + 1
        }
      };
    }
    return next;
  },
  bt09_032_wendigo_wipe: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_032_wendigo_wipe') return null;
    const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    const oppId = effect.opponentPlayerId
      ?? (activePlayerId && activePlayerId !== effect.playerId ? activePlayerId : undefined)
      ?? state.playerOrder.find(pid => pid !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(pid));
    if (!oppId || oppId === effect.playerId) return null;
    const opp = state.players[oppId];
    if (!opp) return null;
    if (opp.avatarZone.length <= 1) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT',
            description: opp.avatarZone.length === 1
              ? `วินดิโก้: ${opp.name} มี Avatar เพียง 1 ใบ ("${opp.avatarZone[0].nameOverride ?? opp.avatarZone[0].card.name}") จึงคงไว้บนสนามทั้งหมด`
              : `วินดิโก้: ${opp.name} ไม่มี Avatar บน Avatar Zone`,
            actorId: plan.actorId
          }
        ]
      };
    }
    if (effect.keepAvatarId) {
      const kept = opp.avatarZone.find(av => av.instanceId === effect.keepAvatarId);
      if (!kept) return null;
      let next = state;
      const toSend = opp.avatarZone.filter(av => av.instanceId !== kept.instanceId);
      for (const avatar of toSend) {
        const moved = moveCardBetweenZones(next, {
          instanceId: avatar.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(avatar),
          effectMove: true,
          playerMandated: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
      return {
        ...recomputeContinuousEffects(next),
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT',
            description: `วินดิโก้: ${opp.name} เลือกคง "${kept.nameOverride ?? kept.card.name}" ไว้บนสนาม และส่ง Avatar ใบอื่น ${toSend.length} ใบลงนรก`,
            actorId: plan.actorId
          }
        ]
      };
    }
    if (
      state.pendingDeckChoice ||
      state.pendingHellChoice ||
      state.pendingModalChoice ||
      state.pendingTopDeckGuess ||
      state.pendingDeckSearchVerification ||
      state.pendingEndPhaseDiscardPlayerId ||
      state.pendingExitPrevention ||
      state.pendingDestructionReplacement
    ) {
      return null;
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = opp.avatarZone.map((av, idx) => {
      const optionIndex = idx + 1;
      optionCardIds[optionIndex] = av.instanceId;
      return {
        index: optionIndex,
        label: `คงไว้: ${av.nameOverride ?? av.card.name} (POWER ${calculateNetPower(av)})`,
        legal: true
      };
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT09_032_KEEP_ONE',
        playerId: oppId,
        actorId: plan.actorId,
        authorizedViewerId: oppId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId } : {}),
        sourceCardName: 'วินดิโก้',
        promptLabel: 'วินดิโก้: เลือก Avatar บน Avatar Zone ของคุณ 1 ใบที่จะคงไว้บนสนาม (ใบอื่นทั้งหมดจะถูกส่งลงนรก)',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  rm01_021_manao_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'rm01_021_manao_hand_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const manao = player.hand.find(card => card.instanceId === effect.sourceInstanceId && card.card.type === 'Avatar');
    if (!manao) return null;
    if (validateAvatarSummonRules(state, effect.playerId, manao, { fromZone: 'hand', viaSourceCardId: manao.instanceId }) !== null) {
      return null;
    }
    let next = state;
    let paidCost = false;
    let exactGemPaid = false;
    let paidCards: CardInstance[] = [];
    if (!player.isCritical) {
      const paymentIds = effect.paymentIds ?? [];
      const effectiveCost = getEffectiveCost(state, effect.playerId, manao);
      const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, effect.playerId, player.hand);
      const paymentCheck = validateGemPayment(player.hand, manao, paymentIds, effectiveCost, { colorlessGemInstanceIds });
      if (!paymentCheck.valid) return null;
      paidCards = paymentIds
        .map(id => player.hand.find(c => c.instanceId === id))
        .filter((c): c is CardInstance => Boolean(c));
      for (const paid of paidCards) {
        const movedCost = moveCardBetweenZones(next, {
          instanceId: paid.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(paid),
          effectMove: true
        });
        if (!movedCost.ok) return null;
        next = movedCost.state;
      }
      paidCost = true;
      exactGemPaid = paymentCheck.exactGemPaid;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: manao.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      paidCost,
      exactGemPaid
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const postPlayer = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(card =>
            card.instanceId === manao.instanceId ? { ...card, isFaceUp: true, isRested: false } : card
          )
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${manao.card.name}: อัญเชิญจากบนมือลง Avatar Zone ของ ${postPlayer.name}${player.isCritical ? ' (สถานะสาหัส — ไม่ต้องจ่าย Cost)' : ' (จ่าย Cost แล้ว)'}`,
          actorId: plan.actorId
        }
      ]
    };
    if (paidCards.length > 0) {
      next = applySummonCostHooks(next, effect.playerId, paidCards, manao).state;
    }
    return recomputeContinuousEffects(next);
  },
  mango_last_words_to_magic_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'mango_last_words_to_magic_zone') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const destroyedByOpponent =
      effect.destroyedByActorId !== undefined && effect.destroyedByActorId !== effect.playerId;
    const destroyedByMangoCard = Boolean(
      effect.destroyedByCardName && effect.destroyedByCardName.includes('มะม่วง')
    );
    if (!destroyedByOpponent && !destroyedByMangoCard) return state;
    let cardInHell: CardInstance | undefined;
    for (const pid of state.playerOrder) {
      const found = state.players[pid]?.hell.find(c => c.instanceId === effect.sourceInstanceId);
      if (found) {
        cardInHell = found;
        break;
      }
    }
    if (!cardInHell) return state;
    const moved = moveCardBetweenZones(state, {
      instanceId: cardInHell.instanceId,
      actorId: plan.actorId,
      destination: 'magicZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return state;
    const targetPlayer = moved.state.players[effect.playerId];
    const normalized: GameState = targetPlayer
      ? {
          ...moved.state,
          players: {
            ...moved.state.players,
            [effect.playerId]: {
              ...targetPlayer,
              magicZone: targetPlayer.magicZone.map(c =>
                c.instanceId === cardInHell!.instanceId ? { ...c, isFaceUp: true, isRested: false } : c
              )
            }
          },
          eventLog: [
            ...moved.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT',
              description: `${cardInHell.card.name}: ถูกทำลาย -> นำไปวางบน Magic Zone ของ ${targetPlayer.name}`,
              actorId: plan.actorId
            }
          ]
        }
      : moved.state;
    return recomputeContinuousEffects(normalized);
  },
  bt10_040_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_040_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const matches = player.deck.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'มะม่วง') &&
      (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้') &&
      !card.card.isOnlyOne
    );
    if (matches.length === 0) {
      const deck = [...player.deck];
      const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:bt10-040-shuffle`);
      for (let index = deck.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(random() * (index + 1));
        [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
      }
      const shuffled: GameState = {
        ...state,
        players: { ...state.players, [player.id]: { ...player, deck } }
      };
      return recomputeContinuousEffects(
        appendGameEvents(shuffled, [{
          type: 'DECK_SHUFFLED',
          playerId: player.id,
          cardCount: deck.length,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-040-empty-shuffle:${player.id}`
        }])
      );
    }
    if (
      state.pendingDeckChoice ||
      state.pendingHellChoice ||
      state.pendingModalChoice ||
      state.pendingTopDeckGuess ||
      state.pendingDeckSearchVerification ||
      state.pendingEndPhaseDiscardPlayerId ||
      state.pendingExitPrevention ||
      state.pendingDestructionReplacement
    ) {
      return null;
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: matches.map(c => c.instanceId),
        minSelect: 0,
        maxSelect: 1,
        destination: 'magicZone',
        unselectedDeckPosition: 'shuffle',
        scoutSourceName: 'ผู้คุมกฎแห่งภาคีมะม่วง',
        expectedRevision
      },
      pendingChoiceContinuation: {
        kind: 'BT10_040_FOLLOWUP',
        actorId: plan.actorId,
        playerId: effect.playerId
      }
    };
  },
  bt10_041_end_phase: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_041_end_phase') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const selfAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!selfAvatar || isCardAbilitiesBlanked(selfAvatar, state.turnNumber)) return state;
    const hasMangoTree = player.magicZone.some(
      c => c.card.type === 'Avatar' && normalizeCardNameText(c.nameOverride ?? c.card.name) === normalizeCardNameText('ต้นมะม่วง')
    );
    if (!hasMangoTree) return state;
    const buffSourceId = `bt10-041-end-buff:${selfAvatar.instanceId}`;
    const canWake = selfAvatar.readySuppressTurn === undefined || selfAvatar.readySuppressTurn < state.turnNumber;
    const nextState: GameState = {
      ...state,
      players: {
        ...state.players,
        [player.id]: {
          ...player,
          avatarZone: player.avatarZone.map(av =>
            av.instanceId === selfAvatar.instanceId
              ? {
                  ...av,
                  ...(canWake ? { isRested: false } : {}),
                  layerModifiers: [
                    ...av.layerModifiers.filter(m => m.sourceCardId !== buffSourceId),
                    { layer: 1 as const, powerMod: 2, sourceCardId: buffSourceId, expiresAt: 'DRAW_PHASE' as const }
                  ]
                }
              : av
          )
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${selfAvatar.card.name}: ตื่นและได้รับ POWER +2 จนถึง Draw Phase ถัดไป`,
          actorId: plan.actorId
        }
      ]
    };
    return recomputeContinuousEffects(nextState);
  },
  bt10_063_mango_roots: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_063_mango_roots' || !effect.targetId) return null;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan, effect.sourceInstanceId);
    let targetCard: CardInstance | undefined;
    if (state.landMagicZone && state.landMagicZone.instanceId === effect.targetId && state.landMagicZone.controllerId !== effect.playerId) {
      targetCard = state.landMagicZone;
    }
    if (!targetCard) {
      for (const pid of state.playerOrder) {
        if (pid === effect.playerId) continue;
        const opp = state.players[pid];
        if (!opp) continue;
        targetCard =
          opp.avatarZone.find(c => c.instanceId === effect.targetId) ??
          opp.constructZone.find(c => c.instanceId === effect.targetId) ??
          opp.magicZone.find(c => c.instanceId === effect.targetId);
        if (targetCard) break;
      }
    }
    if (!targetCard) return null;
    const targeting = preventTargeting(state, plan.actorId, targetCard.instanceId, 'Magic', sourceCardSymbol);
    if (targeting.prevented) return targeting.state;
    const moved = moveCardBetweenZones(state, {
      instanceId: targetCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(targetCard),
      effectMove: true,
      cause: 'EFFECT',
      sourceCardName: 'ไปคุยกับรากมะม่วง',
      preventionContext: {
        sourceCardType: 'Magic',
        ...(sourceCardSymbol ? { sourceCardSymbol } : {})
      }
    });
    if (!moved.ok) return null;
    return recomputeContinuousEffects(moved.state);
  },
  bt11_070_mango_land_recover: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt11_070_mango_land_recover') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const mangoTreeCount = player.magicZone.filter(
      c => c.card.type === 'Avatar' && normalizeCardNameText(c.nameOverride ?? c.card.name) === normalizeCardNameText('ต้นมะม่วง')
    ).length;
    if (mangoTreeCount < 4) return null;
    const isEligible = (card: CardInstance) =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'มะม่วง') &&
      (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้');
    if (effect.hellTargetId) {
      const target = player.hell.find(c => c.instanceId === effect.hellTargetId && isEligible(c));
      if (!target) return null;
      const moved = moveCardBetweenZones(state, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'magicZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      const postPlayer = moved.state.players[effect.playerId];
      return recomputeContinuousEffects({
        ...moved.state,
        players: {
          ...moved.state.players,
          [effect.playerId]: {
            ...postPlayer,
            magicZone: postPlayer.magicZone.map(c =>
              c.instanceId === target.instanceId ? { ...c, isFaceUp: true, isRested: false } : c
            )
          }
        }
      });
    }
    const choice = beginHellChoice(state, {
      effectKind: 'recover_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: plan.actorId,
      count: 1,
      minSelect: 1,
      maxSelect: 1,
      cardType: 'Avatar',
      names: [{ value: 'มะม่วง', matching: 'DELIMITED_WORD_SEQUENCE' }],
      symbol: 'ต้นไม้',
      destination: 'magicZone',
      destinationPlayerId: effect.playerId
    });
    return choice.ok ? choice.state : null;
  },
  bt12_046_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_046_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (getRemainingAvatarSlots(player) <= 0) return state;
    const isMangoTree = (card: CardInstance) =>
      card.card.type === 'Avatar' &&
      normalizeCardNameText(card.nameOverride ?? card.card.name) === normalizeCardNameText('ต้นมะม่วง') &&
      validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'hell' }) === null;
    const candidates = player.hell.filter(isMangoTree);
    if (candidates.length === 0) return state;
    if (effect.hellTargetId) {
      const target = candidates.find(c => c.instanceId === effect.hellTargetId);
      if (!target) return null;
      const moved = moveCardBetweenZones(state, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      const postPlayer = moved.state.players[effect.playerId];
      return recomputeContinuousEffects({
        ...moved.state,
        players: {
          ...moved.state.players,
          [effect.playerId]: {
            ...postPlayer,
            avatarZone: postPlayer.avatarZone.map(av =>
              av.instanceId === target.instanceId
                ? {
                    ...av,
                    isFaceUp: true,
                    isRested: false,
                    grantedMangoLastWords: true,
                    layerModifiers: [
                      ...av.layerModifiers,
                      { layer: 3 as const, powerMod: 2, sourceCardId: 'bt12_046_juti' }
                    ]
                  }
                : av
            )
          }
        }
      });
    }
    const choice = beginHellChoice(state, {
      effectKind: 'summon_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: plan.actorId,
      count: 1,
      minSelect: 1,
      maxSelect: 1,
      cardType: 'Avatar',
      names: [{ value: 'ต้นมะม่วง', matching: 'EXACT_CARD_NAME' }],
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      grantPowerBonus: 2,
      grantMangoLastWords: true
    });
    return choice.ok ? choice.state : state;
  },
  bt12_047_attack_wake: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_047_attack_wake') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const selfAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!selfAvatar || isCardAbilitiesBlanked(selfAvatar, state.turnNumber)) return state;
    const hasMangoTree = player.magicZone.some(
      c => c.card.type === 'Avatar' && normalizeCardNameText(c.nameOverride ?? c.card.name) === normalizeCardNameText('ต้นมะม่วง')
    );
    if (!hasMangoTree) return state;
    const canWake = selfAvatar.readySuppressTurn === undefined || selfAvatar.readySuppressTurn < state.turnNumber;
    if (!canWake) return state;
    const nextState: GameState = {
      ...state,
      players: {
        ...state.players,
        [player.id]: {
          ...player,
          avatarZone: player.avatarZone.map(av =>
            av.instanceId === selfAvatar.instanceId ? { ...av, isRested: false } : av
          )
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${selfAvatar.card.name}: ตื่นจากการโจมตี (มี "ต้นมะม่วง" บน Magic Zone)`,
          actorId: plan.actorId
        }
      ]
    };
    return recomputeContinuousEffects(nextState);
  },
  cc01_050_sd_plaza: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_050_sd_plaza') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (
      state.pendingDeckChoice ||
      state.pendingHellChoice ||
      state.pendingModalChoice ||
      state.pendingTopDeckGuess ||
      state.pendingDeckSearchVerification ||
      state.pendingEndPhaseDiscardPlayerId ||
      state.pendingExitPrevention ||
      state.pendingDestructionReplacement
    ) {
      return null;
    }
    const canOpt1 = player.hand.length >= 1;
    const canOpt2 =
      getRemainingAvatarSlots(player) > 0 &&
      player.magicZone.some(
        card =>
          card.card.type === 'Avatar' &&
          validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'magicZone' }) === null
      );
    if (!canOpt1 && !canOpt2) return null;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC01_050_CHOICE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        ...(effect.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId } : {}),
        sourceCardName: 'SD Plaza สายเหนือเก่า',
        promptLabel: 'เลือกความสามารถของ "SD Plaza สายเหนือเก่า" 1 อย่าง:',
        options: [
          {
            index: 1,
            label: '1) ทิ้งการ์ดบนมือ 1 ใบ : สอดแนม 3 ใบ วาง Avatar 1 ใบที่ Magic Zone',
            legal: canOpt1,
            ...(!canOpt1 ? { disabledReason: 'ไม่มีการ์ดบนมือสำหรับทิ้ง' } : {})
          },
          {
            index: 2,
            label: '2) อัญเชิญ Avatar 1 ใบจาก Magic Zone ในสภาพตื่น',
            legal: canOpt2,
            ...(!canOpt2 ? { disabledReason: 'ไม่มี Avatar บน Magic Zone หรือช่อง Avatar Zone เต็ม' } : {})
          }
        ],
        expectedRevision
      }
    };
  },
  cc03_021_hand_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_021_hand_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const source = player.hand.find(c => c.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    if (validateAvatarSummonRules(state, effect.playerId, source, { fromZone: 'hand', viaSourceCardId: source.instanceId }) !== null) {
      return null;
    }
    const costIds = effect.costMagicZoneIds;
    if (costIds.length !== 2 || new Set(costIds).size !== 2) return null;
    const costCards = costIds.map(id => player.magicZone.find(c => c.instanceId === id));
    if (
      costCards.some(
        c =>
          !c ||
          c.card.type !== 'Avatar' ||
          !cardMatchesName(c, 'มะม่วง') ||
          !(calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('ต้นไม้')
      )
    ) {
      return null;
    }
    let next = state;
    for (const costCard of costCards as CardInstance[]) {
      const movedCost = moveCardBetweenZones(next, {
        instanceId: costCard.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(costCard),
        effectMove: true
      });
      if (!movedCost.ok) return null;
      next = movedCost.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const postPlayer = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(av =>
            av.instanceId === source.instanceId ? { ...av, isFaceUp: true, isRested: false } : av
          )
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${source.card.name}: ส่ง "มะม่วง" {ต้นไม้} บน Magic Zone 2 ใบลงนรก -> อัญเชิญจากบนมือ`,
          actorId: plan.actorId
        }
      ]
    };
    return recomputeContinuousEffects(next);
  },
  prmo_140_magic_zone_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_140_magic_zone_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const source = player.magicZone.find(c => c.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    if (validateAvatarSummonRules(state, effect.playerId, source, { fromZone: 'magicZone', viaSourceCardId: source.instanceId }) !== null) {
      return null;
    }
    const costIds = effect.costMagicZoneIds;
    if (costIds.length !== 5 || new Set(costIds).size !== 5 || costIds.includes(source.instanceId)) return null;
    const costCards = costIds.map(id => player.magicZone.find(c => c.instanceId === id));
    if (
      costCards.some(
        c =>
          !c ||
          c.card.type !== 'Avatar' ||
          !cardMatchesName(c, 'มะม่วง') ||
          !(calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('ต้นไม้')
      )
    ) {
      return null;
    }
    let next = state;
    for (const costCard of costCards as CardInstance[]) {
      const movedCost = moveCardBetweenZones(next, {
        instanceId: costCard.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(costCard),
        effectMove: true
      });
      if (!movedCost.ok) return null;
      next = movedCost.state;
    }
    const summoned = moveCardBetweenZones(next, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      paidCost: true
    });
    if (!summoned.ok) return null;
    next = summoned.state;
    const postPlayer = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(av =>
            av.instanceId === source.instanceId ? { ...av, isFaceUp: true, isRested: false } : av
          )
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `${source.card.name}: ส่ง "มะม่วง" {ต้นไม้} บน Magic Zone 5 ใบลงนรก -> อัญเชิญ จุติ`,
          actorId: plan.actorId
        }
      ]
    };
    return recomputeContinuousEffects(next);
  },
  prmo_140_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_140_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const matches = player.hell.filter(
      card =>
        card.card.type === 'Avatar' &&
        cardMatchesName(card, 'มะม่วง') &&
        (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้')
    );
    if (matches.length === 0) return state;
    const distinctNames = new Set(matches.map(c => (c.nameOverride ?? c.card.name).trim()));
    const choice = beginHellChoice(state, {
      effectKind: 'recover_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: plan.actorId,
      count: Math.max(1, distinctNames.size),
      minSelect: 0,
      maxSelect: distinctNames.size,
      uniqueNamesOnly: true,
      cardType: 'Avatar',
      names: [{ value: 'มะม่วง', matching: 'DELIMITED_WORD_SEQUENCE' }],
      symbol: 'ต้นไม้',
      destination: 'magicZone',
      destinationPlayerId: effect.playerId
    });
    return choice.ok ? choice.state : state;
  },
  prmo_140_summon_from_magic_zone: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_140_summon_from_magic_zone' || !effect.targetInstanceId) return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const target = player.magicZone.find(
      c =>
        c.instanceId === effect.targetInstanceId &&
        c.card.type === 'Avatar' &&
        cardMatchesName(c, 'มะม่วง') &&
        validateAvatarSummonRules(state, effect.playerId, c, { fromZone: 'magicZone' }) === null
    );
    if (!target) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: target.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      paidCost: true
    });
    if (!moved.ok) return null;
    const postPlayer = moved.state.players[effect.playerId];
    return recomputeContinuousEffects({
      ...moved.state,
      players: {
        ...moved.state.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(av =>
            av.instanceId === target.instanceId ? { ...av, isFaceUp: true, isRested: false } : av
          )
        }
      },
      eventLog: [
        ...moved.state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT',
          description: `อัญเชิญ จุติ "${target.card.name}" จาก Magic Zone ในสภาพตื่น`,
          actorId: plan.actorId
        }
      ]
    });
  },
  prmo_153_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_153_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const mangoTreeCount = player.magicZone.filter(
      c => c.card.type === 'Avatar' && normalizeCardNameText(c.nameOverride ?? c.card.name) === normalizeCardNameText('ต้นมะม่วง')
    ).length;
    const maxCost = 2 + mangoTreeCount;
    const sourceCardSymbol = resolvePlanSourceSymbol(state, plan, effect.sourceInstanceId) ?? 'ต้นไม้';
    const eligibleTargets: CardInstance[] = [];
    for (const pid of state.playerOrder) {
      if (pid === effect.playerId) continue;
      for (const av of state.players[pid]?.avatarZone ?? []) {
        if (calculateEffectiveCost(av) > maxCost) continue;
        if (preventTargeting(state, plan.actorId, av.instanceId, 'Avatar', sourceCardSymbol).prevented) continue;
        eligibleTargets.push(av);
      }
    }
    if (eligibleTargets.length === 0) return state;
    if (effect.targetAvatarId) {
      const target = eligibleTargets.find(av => av.instanceId === effect.targetAvatarId);
      if (!target) return null;
      const moved = moveCardBetweenZones(state, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(target),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: 'ดยุกแห่งภาคีมะม่วง',
        preventionContext: { sourceCardType: 'Avatar', sourceCardSymbol }
      });
      if (!moved.ok) return null;
      return recomputeContinuousEffects(moved.state);
    }
    if (
      state.pendingDeckChoice ||
      state.pendingHellChoice ||
      state.pendingModalChoice ||
      state.pendingTopDeckGuess ||
      state.pendingDeckSearchVerification ||
      state.pendingEndPhaseDiscardPlayerId ||
      state.pendingExitPrevention ||
      state.pendingDestructionReplacement
    ) {
      return null;
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'PRMO_153_TARGET',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        ...(effect.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId } : {}),
        sourceCardName: 'ดยุกแห่งภาคีมะม่วง',
        promptLabel: `เลือกทำลาย Avatar ฝ่ายตรงข้ามที่มี Cost ไม่เกิน ${maxCost} (2 + ต้นมะม่วง ${mangoTreeCount} ใบ) 1 ใบ:`,
        options: eligibleTargets.map((av, idx) => ({
          index: idx + 1,
          label: `${av.card.name} (Cost ${calculateEffectiveCost(av)}, PWR ${calculateNetPower(av)})`,
          legal: true
        })),
        optionCardIds: Object.fromEntries(eligibleTargets.map((av, idx) => [idx + 1, av.instanceId])),
        expectedRevision
      }
    };
  },
  bt02_006_rich_man_negate: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt02_006_rich_man_negate') return null;
    const player = state.players[effect.playerId];
    const source = player?.avatarZone.find(avatar => avatar.instanceId === effect.sourceInstanceId);
    if (!player || !source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    if (!state.reactionWindow) return null;
    const giveCard = effect.giveCardId
      ? player.hand.find(card => card.instanceId === effect.giveCardId)
      : player.hand[0];
    if (!giveCard) return null;

    // Identify the opponent whose ability/magic is being negated BEFORE mutating hand.
    const rw = state.reactionWindow;
    const chainCopy = [...(rw.chain ?? [])];
    let targetChainIndex = -1;
    let opponentId: string | undefined;
    for (let i = chainCopy.length - 1; i >= 0; i -= 1) {
      const entry = chainCopy[i];
      if (entry.entryType === 'REACT_MAGIC') {
        if (entry.playerId !== effect.playerId) {
          targetChainIndex = i;
          opponentId = entry.playerId;
          break;
        }
      } else if (!entry.cancelled && entry.controllerId !== effect.playerId) {
        targetChainIndex = i;
        opponentId = entry.controllerId;
        break;
      }
    }
    if (!opponentId) {
      if (rw.pendingReaction && rw.pendingReaction.playerId !== effect.playerId) {
        opponentId = rw.pendingReaction.playerId;
      } else if (rw.pendingAction && rw.pendingAction.actorId !== effect.playerId) {
        opponentId = rw.pendingAction.actorId;
      } else if (rw.trigger.actorId !== effect.playerId) {
        opponentId = rw.trigger.actorId;
      }
    }
    if (!opponentId || !state.players[opponentId]) return null;

    const given = moveCardBetweenZones(state, {
      instanceId: giveCard.instanceId,
      actorId: plan.actorId,
      destination: 'hand',
      destinationPlayerId: opponentId,
      effectMove: true,
      allowHandTransfer: true,
      cause: 'PLAYER_ACTION'
    });
    if (!given.ok) return null;

    const players = { ...given.state.players };
    let nextWindow: ReactionWindow | undefined = given.state.reactionWindow;
    const cancelEvents: import('./gameEvents').GameEvent[] = [];
    const sendCancelledMagicToHell = (magicCard: CardInstance, controllerId: string) => {
      const controller = players[controllerId];
      if (controller) {
        players[controllerId] = {
          ...controller,
          magicZone: controller.magicZone.filter(c => c.instanceId !== magicCard.instanceId)
        };
      }
      const ownerId = getOriginalOwnerId(magicCard);
      const owner = players[ownerId];
      if (owner && !owner.hell.some(c => c.instanceId === magicCard.instanceId)) {
        players[ownerId] = {
          ...owner,
          hell: [...owner.hell, { ...magicCard, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
        };
      }
    };

    if (nextWindow) {
      const chain = [...(nextWindow.chain ?? [])];
      if (targetChainIndex >= 0 && targetChainIndex < chain.length) {
        const entry = chain[targetChainIndex];
        if (entry.entryType === 'REACT_MAGIC') {
          chain.splice(targetChainIndex, 1);
          sendCancelledMagicToHell(entry.sourceCard, entry.playerId);
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: entry.sourceCard.instanceId,
            targetKind: 'CHAIN_ENTRY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt02-006-cancel:${entry.sourceCard.instanceId}`
          });
        } else {
          chain[targetChainIndex] = { ...entry, cancelled: true };
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: entry.sourceCardId,
            targetKind: 'CHAIN_ENTRY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt02-006-cancel:${entry.sourceCardId}`
          });
        }
        nextWindow = { ...nextWindow, chain };
      } else if (nextWindow.pendingReaction && nextWindow.pendingReaction.playerId !== effect.playerId) {
        sendCancelledMagicToHell(nextWindow.pendingReaction.sourceCard, nextWindow.pendingReaction.playerId);
        cancelEvents.push({
          type: 'ACTION_CANCELLED',
          actorId: effect.playerId,
          targetInstanceId: nextWindow.pendingReaction.sourceCard.instanceId,
          targetKind: 'MAGIC_PLAY',
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt02-006-cancel:${nextWindow.pendingReaction.sourceCard.instanceId}`
        });
        nextWindow = { ...nextWindow, pendingReaction: undefined, pendingAction: undefined };
      } else if (nextWindow.pendingAction && nextWindow.pendingAction.actorId !== effect.playerId) {
        const pa = nextWindow.pendingAction;
        if (pa.type === 'RESOLVE_MAGIC') {
          sendCancelledMagicToHell(pa.sourceCard, pa.actorId);
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'MAGIC_PLAY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt02-006-cancel:${pa.sourceCard.instanceId}`
          });
        } else if ('sourceCard' in pa && pa.sourceCard) {
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'ABILITY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt02-006-cancel:${pa.sourceCard.instanceId}`
          });
        }
        nextWindow = { ...nextWindow, pendingAction: undefined };
      }
      if (
        nextWindow &&
        (nextWindow.chain?.length ?? 0) === 0 &&
        !nextWindow.pendingAction &&
        !nextWindow.pendingReaction
      ) {
        nextWindow = undefined;
      }
    }

    // Lock controller from using any React Magic for the rest of this turn.
    players[effect.playerId] = {
      ...players[effect.playerId],
      reactMagicLockedTurn: state.turnNumber
    };

    const updated = recomputeContinuousEffects({ ...given.state, players, reactionWindow: nextWindow });
    return cancelEvents.length ? appendGameEvents(updated, cancelEvents) : updated;
  },
  bt03_057_expensive_kingdom_search: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt03_057_expensive_kingdom_search') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const hasQualifyingOpponent = state.playerOrder.some(pid => {
      if (pid === effect.playerId || (state.eliminatedPlayerIds ?? []).includes(pid)) return false;
      const opp = state.players[pid];
      if (!opp) return false;
      const totalCost = opp.avatarZone.reduce((sum, av) => sum + calculateEffectiveCost(av), 0);
      return totalCost <= 4;
    });
    if (!hasQualifyingOpponent) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!discarded.ok) return null;
    let next = discarded.state;
    const curPlayer = next.players[effect.playerId];
    const normalizeName = (text: string) => normalizeCardNameText(text).replace(/\s+/g, ' ').trim();
    const targetName = 'ราชาอาณาจักรของแพง พระเจ้านิโคไล';
    const matches = curPlayer.deck.filter(card => normalizeName(card.card.name) === targetName);
    let foundCardId: string | undefined;
    if (matches.length > 0) {
      const chosen = effect.deckTargetId
        ? matches.find(card => card.instanceId === effect.deckTargetId) ?? matches[0]
        : matches[0];
      const moved = moveCardBetweenZones(next, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(chosen),
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      foundCardId = chosen.instanceId;
    }
    const postPlayer = next.players[effect.playerId];
    const deck = [...postPlayer.deck];
    const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt03-057-search`);
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents({
      ...next,
      players: { ...next.players, [effect.playerId]: { ...postPlayer, deck } }
    }, [
      {
        type: 'DECK_SEARCHED',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        destination: 'hand',
        ...(foundCardId ? { instanceId: foundCardId } : {}),
        found: Boolean(foundCardId),
        eventId: `${next.id}:${baseSeq}:bt03-057-search`
      },
      {
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: deck.length,
        eventId: `${next.id}:${baseSeq + 1}:bt03-057-shuffle`
      }
    ]));
  },
  bt10_003_modal_search: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_003_modal_search') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!discarded.ok) return null;
    let next = discarded.state;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const sourceCard = sourceId ? findAnyCardInState(next, sourceId) : undefined;
    if (effect.mode === 1 || effect.mode === 2) {
      const targetName = effect.mode === 1 ? 'พี่ซี๊ด แก๊งขยะ' : 'เบรกเกต แก๊งขยะ';
      const normalizeName = (text: string) => normalizeCardNameText(text).replace(/\s+/g, ' ').trim();
      const curPlayer = next.players[effect.playerId];
      const matches = curPlayer.deck.filter(card =>
        card.card.type === 'Avatar' && normalizeName(card.card.name) === targetName
      );
      let foundCardId: string | undefined;
      if (matches.length > 0) {
        const chosen = effect.deckTargetId
          ? matches.find(card => card.instanceId === effect.deckTargetId) ?? matches[0]
          : matches[0];
        const moved = moveCardBetweenZones(next, {
          instanceId: chosen.instanceId,
          actorId: plan.actorId,
          destination: 'hand',
          destinationPlayerId: getOriginalOwnerId(chosen),
          effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
        foundCardId = chosen.instanceId;
      }
      const postPlayer = next.players[effect.playerId];
      const deck = [...postPlayer.deck];
      const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt10-003-mode:${effect.mode}`);
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      const baseSeq = next.gameEvents?.length ?? 0;
      return recomputeContinuousEffects(appendGameEvents({
        ...next,
        players: { ...next.players, [effect.playerId]: { ...postPlayer, deck } }
      }, [
        {
          type: 'DECK_SEARCHED',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          destination: 'hand',
          ...(foundCardId ? { instanceId: foundCardId } : {}),
          found: Boolean(foundCardId),
          eventId: `${next.id}:${baseSeq}:bt10-003-search:${effect.mode}`
        },
        {
          type: 'DECK_SHUFFLED',
          playerId: effect.playerId,
          cardCount: deck.length,
          eventId: `${next.id}:${baseSeq + 1}:bt10-003-shuffle:${effect.mode}`
        }
      ]));
    }
    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return {
      ...next,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT10_003_CHOICE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        ...(sourceId ? { sourceCardInstanceId: sourceId } : {}),
        sourceCardName: sourceCard?.card.name ?? 'พี่บูม แก๊งขยะ',
        promptLabel: 'เลือกปฏิบัติ : เลือกค้นหา Avatar จาก Deck ขึ้นมือ 1 ใบ',
        options: [
          { index: 1, label: '1) นำ Avatar "พี่ซี๊ด แก๊งขยะ" 1 ใบจาก Deck เรา ขึ้นมือ จากนั้นสับ Deck', legal: true },
          { index: 2, label: '2) นำ Avatar "เบรกเกต แก๊งขยะ" 1 ใบจาก Deck เรา ขึ้นมือ จากนั้นสับ Deck', legal: true }
        ],
        expectedRevision
      }
    };
  },
  bt10_003_unite_buff: ({ state, effect }) => {
    if (effect.kind !== 'bt10_003_unite_buff') return null;
    const supporter = normalizeCardNameText(effect.supporterCardName ?? '').replace(/\s+/g, ' ').trim();
    if (supporter !== 'พี่ซี๊ด แก๊งขยะ') return state;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return state;
    const seq = state.gameEvents?.length ?? 0;
    const updatedAvatarZone = player.avatarZone.map(av =>
      cardMatchesName(av, 'แก๊งขยะ', false)
        ? {
            ...av,
            layerModifiers: [
              ...av.layerModifiers,
              {
                layer: 1 as const,
                powerMod: 1,
                sourceCardId: `bt10-003-unite:${effect.sourceInstanceId}:${seq}`,
                permanent: true
              }
            ]
          }
        : av
    );
    const updatedAttacker = updatedAvatarZone.find(av => av.instanceId === state.battleContext?.attackerInstanceId);
    const battleContext = state.battleContext && updatedAttacker
      ? { ...state.battleContext, snapshotPower: calculateSnapshotPower(updatedAttacker) }
      : state.battleContext;
    return recomputeContinuousEffects({
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: { ...player, avatarZone: updatedAvatarZone }
      },
      battleContext
    });
  },
  bt10_013_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_013_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const normalizeName = (text: string) => normalizeCardNameText(text).replace(/\s+/g, ' ').trim();
    const targetName = 'พี่บูม แก๊งขยะ';
    const matches = player.deck.filter(card =>
      card.card.type === 'Avatar' && normalizeName(card.card.name) === targetName
    );
    let next = state;
    let foundCardId: string | undefined;
    if (matches.length > 0) {
      const chosen = effect.deckTargetId
        ? matches.find(card => card.instanceId === effect.deckTargetId) ?? matches[0]
        : matches[0];
      const moved = moveCardBetweenZones(next, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(chosen),
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      foundCardId = chosen.instanceId;
    }
    const postPlayer = next.players[effect.playerId];
    const deck = [...postPlayer.deck];
    const random = deterministicRandom(`${next.id}:${next.turnNumber}:${next.eventLog.length}:bt10-013-juti`);
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const nextHandCostMods = [
      ...(postPlayer.handCostModifiersThisTurn ?? []),
      { nameIncludes: 'พี่บูม แก๊งขยะ', exactName: true, delta: -1, expiresTurnNumber: next.turnNumber }
    ];
    const baseSeq = next.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents({
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          deck,
          handCostModifiersThisTurn: nextHandCostMods
        }
      }
    }, [
      {
        type: 'DECK_SEARCHED',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        destination: 'hand',
        ...(foundCardId ? { instanceId: foundCardId } : {}),
        found: Boolean(foundCardId),
        eventId: `${next.id}:${baseSeq}:bt10-013-juti-search`
      },
      {
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: deck.length,
        eventId: `${next.id}:${baseSeq + 1}:bt10-013-juti-shuffle`
      }
    ]));
  },
  bt10_013_unite_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_013_unite_summon') return null;
    const supporter = normalizeCardNameText(effect.supporterCardName ?? '').replace(/\s+/g, ' ').trim();
    if (supporter !== 'พี่ซี๊ด แก๊งขยะ') return state;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return state;
    const freeSlots = getRemainingAvatarSlots(player);
    if (freeSlots <= 0) return state;
    const selfNameNorm = normalizeCardNameText(source.nameOverride ?? source.card.name).replace(/\s+/g, ' ').trim();
    const candidates = player.hell.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'แก๊งขยะ', false) &&
      normalizeCardNameText(card.card.name).replace(/\s+/g, ' ').trim() !== selfNameNorm &&
      !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '') &&
      validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'hell' }) === null
    );
    if (candidates.length === 0) return state;
    const distinctNames = new Set(candidates.map(c => normalizeCardNameText(c.card.name).replace(/\s+/g, ' ').trim())).size;
    const maxSelect = Math.min(2, freeSlots, distinctNames);
    if (maxSelect <= 0) return state;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingHellChoice: {
        effectKind: 'summon_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: candidates.map(c => c.instanceId),
        minSelect: 1,
        maxSelect,
        cardType: 'Avatar',
        names: [{ value: 'แก๊งขยะ', matching: 'DELIMITED_WORD_SEQUENCE' }],
        excludeExactName: source.nameOverride ?? source.card.name,
        uniqueNamesOnly: true,
        destination: 'avatarZone',
        rested: false,
        expectedRevision
      }
    };
  },
  bt10_032_hell_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_032_hell_summon') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.hell.find(card => card.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    const summonedTrashGang = (player.summonedAvatarNamesThisTurn ?? []).some(name => name.includes('แก๊งขยะ'));
    if (!summonedTrashGang) return null;
    const hasZeedOnField = player.avatarZone.some(av =>
      normalizeCardNameText(av.nameOverride ?? av.card.name).replace(/\s+/g, ' ').trim() === 'พี่ซี๊ด แก๊งขยะ'
    );
    if (hasZeedOnField) return null;
    if (getRemainingAvatarSlots(player) <= 0) return null;
    if (validateAvatarSummonRules(state, effect.playerId, source, { fromZone: 'hell', viaSourceCardId: source.instanceId }) !== null) {
      return null;
    }
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;
    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!discarded.ok) return null;
    const summoned = moveCardBetweenZones(discarded.state, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!summoned.ok) return null;
    const postPlayer = summoned.state.players[effect.playerId];
    const nextState: GameState = {
      ...summoned.state,
      players: {
        ...summoned.state.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(av => av.instanceId === source.instanceId ? { ...av, isRested: false } : av)
        }
      }
    };
    const baseSeq = nextState.gameEvents?.length ?? 0;
    return recomputeContinuousEffects(appendGameEvents(nextState, [{
      type: 'AVATAR_SUMMONED',
      instanceId: source.instanceId,
      playerId: effect.playerId,
      eventId: `${nextState.id}:${baseSeq}:bt10-032-hell-summon:${source.instanceId}`
    }]));
  },
  bt10_047_unite_wake: ({ state, effect }) => {
    if (effect.kind !== 'bt10_047_unite_wake') return null;
    const supporter = normalizeCardNameText(effect.supporterCardName ?? '').replace(/\s+/g, ' ').trim();
    if (supporter !== 'พี่ซี๊ด แก๊งขยะ') return state;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return state;
    if (source.readySuppressTurn !== undefined && source.readySuppressTurn >= state.turnNumber) {
      return state;
    }
    return {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(av => av.instanceId === source.instanceId ? { ...av, isRested: false } : av)
        }
      }
    };
  },
  rm01_011_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'rm01_011_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceName = 'หุ่นนักรบผู้กล้าปีศาจ : อีวิลไมเกรน';
    if (player.activeActionLocks?.blockAvatarMill) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_PREVENTED',
            description: `${sourceName}: ติดสถานะห้าม ธรณีสูบ ของ Avatar — ไม่สามารถใช้ความสามารถ จุติ ได้`,
            actorId: plan.actorId
          }
        ]
      };
    }
    if (player.deck.length < 5) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_FIZZLED',
            description: `${sourceName}: การ์ดใน Deck เหลือ ${player.deck.length} ใบ (น้อยกว่า 5 ใบ) — ไม่สามารถจ่าย Cost ธรณีสูบ 5 ใบได้`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const afterMill = executeMillWithHooks(state, {
      actorId: plan.actorId,
      targetPlayerId: effect.playerId,
      count: 5,
      sourceCardName: sourceName,
      sourceCardType: 'Avatar'
    });
    if (!afterMill) return null;
    const updatedPlayer = afterMill.players[effect.playerId];
    if (!updatedPlayer) return null;
    const isHeroWeaponCard = (card: CardInstance): boolean => {
      const name = card.nameOverride ?? card.card.name;
      return name.includes('อาวุธหุ่นนักรบผู้กล้า') || name.includes('อาวุธนักรบผู้กล้า');
    };
    const matches = updatedPlayer.hell.filter(isHeroWeaponCard);
    if (matches.length === 0) {
      return {
        ...afterMill,
        eventLog: [
          ...afterMill.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: จุติ ธรณีสูบ 5 ใบแล้ว แต่ไม่มี "อาวุธหุ่นนักรบผู้กล้า" ในนรก`,
            actorId: plan.actorId
          }
        ]
      };
    }
    if (effect.hellTargetId) {
      const chosen = matches.find(c => c.instanceId === effect.hellTargetId);
      if (!chosen) return null;
      const moved = moveCardBetweenZones(afterMill, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(chosen),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: sourceName
      });
      if (!moved.ok) return null;
      return {
        ...moved.state,
        eventLog: [
          ...moved.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: จุติ ธรณีสูบ 5 ใบ และนำ "${chosen.card.name}" จากนรกขึ้นมือ`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const choice = beginHellChoice(afterMill, {
      effectKind: 'recover_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: effect.playerId,
      cardType: 'ANY',
      names: [
        { value: 'อาวุธหุ่นนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' },
        { value: 'อาวุธนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' }
      ],
      destination: 'hand',
      count: 1,
      minSelect: 1,
      maxSelect: 1
    });
    if (choice.ok) {
      return {
        ...choice.state,
        eventLog: [
          ...choice.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: จุติ ธรณีสูบ 5 ใบ — เลือก "อาวุธหุ่นนักรบผู้กล้า" จากนรก 1 ใบขึ้นมือ`,
            actorId: plan.actorId
          }
        ]
      };
    }
    // Fallback when a milled card already opened a pending choice: recover the first eligible Hero Weapon cleanly.
    const fallbackCard = matches[0];
    const moved = moveCardBetweenZones(afterMill, {
      instanceId: fallbackCard.instanceId,
      actorId: plan.actorId,
      destination: 'hand',
      destinationPlayerId: getOriginalOwnerId(fallbackCard),
      effectMove: true,
      cause: 'EFFECT',
      sourceCardName: sourceName
    });
    if (!moved.ok) return afterMill;
    return {
      ...moved.state,
      eventLog: [
        ...moved.state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${sourceName}: จุติ ธรณีสูบ 5 ใบ และนำ "${fallbackCard.card.name}" จากนรกขึ้นมือ`,
          actorId: plan.actorId
        }
      ]
    };
  },
  rm01_011_mod_scout_mill: ({ state, plan, effect }) => {
    if (effect.kind !== 'rm01_011_mod_scout_mill') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return state;
    if (player.activeActionLocks?.blockAvatarScout) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_PREVENTED',
            description: `${source.card.name}: ติดสถานะห้าม สอดแนม ของ Avatar — ความสามารถไม่ทำงาน`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const oppId = state.playerOrder.find(id => id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    const opp = oppId ? state.players[oppId] : undefined;
    if (!oppId || !opp || opp.deck.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_FIZZLED',
            description: `${source.card.name}: Deck ฝ่ายตรงข้ามไม่มีการ์ดให้สอดแนม`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const topCard = opp.deck[0];
    const baseSeq = state.gameEvents?.length ?? 0;
    let next = appendGameEvents(state, [{
      type: 'DECK_SCOUTED',
      deckOwnerId: oppId,
      viewerId: effect.playerId,
      cardInstanceIds: [topCard.instanceId],
      eventId: `${state.id}:${baseSeq}:rm01-011-scout:${topCard.instanceId}`
    }]);

    // KD04-012 ("สุดยอดท่าไม้ตายผู้กล้า THE END"): if scouted by a "ไมเกรน" Avatar (RM01-011), return to owner's hand!
    if (isKd04012TheEnd(topCard)) {
      const ownerId = getOriginalOwnerId(topCard);
      const moved = moveCardBetweenZones(next, {
        instanceId: topCard.instanceId,
        actorId: ownerId,
        destination: 'hand',
        destinationPlayerId: ownerId,
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: topCard.card.name
      });
      if (!moved.ok) return null;
      next = moved.state;
      const postOpp = next.players[oppId];
      if (postOpp && postOpp.deck.length === 0) {
        next = appendGameEvents(next, [{
          type: 'PLAYER_DECKED_OUT',
          playerId: oppId,
          eventId: `${next.id}:${next.gameEvents?.length ?? 0}:rm01-011-deckout:${oppId}`
        }]);
      }
      return {
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${topCard.card.name}: ถูก สอดแนม ด้วย Avatar "ไมเกรน" (${source.card.name}) — นำการ์ดใบนี้ขึ้นมือ`,
            actorId: ownerId
          }
        ]
      };
    }

    if (topCard.card.type === 'Magic') {
      const moved = moveCardBetweenZones(next, {
        instanceId: topCard.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(topCard),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: source.card.name
      });
      if (!moved.ok) return null;
      next = moved.state;
      const postOpp = next.players[oppId];
      if (postOpp && postOpp.deck.length === 0) {
        next = appendGameEvents(next, [{
          type: 'PLAYER_DECKED_OUT',
          playerId: oppId,
          eventId: `${next.id}:${next.gameEvents?.length ?? 0}:rm01-011-deckout:${oppId}`
        }]);
      }
      return {
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${source.card.name}: สอดแนม Deck ของ ${opp.name} พบ Magic Card "${topCard.card.name}" — ส่งลงนรก`,
            actorId: plan.actorId
          }
        ]
      };
    }

    // Non-Magic: place on the bottom of opponent's Deck without leaking card identity to public logs.
    const currentOpp = next.players[oppId];
    const remainingDeck = currentOpp.deck.filter(c => c.instanceId !== topCard.instanceId);
    const placedBottomCard: CardInstance = { ...topCard, isFaceUp: false, isRested: false };
    next = {
      ...next,
      players: {
        ...next.players,
        [oppId]: {
          ...currentOpp,
          deck: [...remainingDeck, placedBottomCard]
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${source.card.name}: สอดแนม Deck ของ ${opp.name} 1 ใบ — ไม่ใช่ Magic Card นำไว้ใต้ Deck`,
          actorId: plan.actorId
        }
      ],
      ...(!next.pendingHandReveal && !next.pendingModalChoice && !next.pendingHellChoice && !next.pendingDeckChoice
        ? {
            pendingHandReveal: {
              id: `${next.id}:${next.turnNumber}:${next.eventLog.length}:rm01-011-scout:${topCard.instanceId}`,
              kind: 'DECK_SCOUT' as const,
              viewerId: effect.playerId,
              targetPlayerId: oppId,
              sourceCardName: source.card.name,
              subtitle: `ไม่ใช่ Magic Card — นำไว้ใต้ Deck ของ ${opp.name} แล้ว`,
              cards: [topCard],
              totalHandCount: 1,
              turnNumber: next.turnNumber,
              expectedRevision: next.stateRevision ?? 0
            }
          }
        : {})
    };
    return next;
  },
  cc03_049_on_equip_destroy_magic: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_049_on_equip_destroy_magic') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceName = 'อาวุธหุ่นนักรบผู้กล้า "แคนเซอร์บลาสเตอร์"';
    const oppMagicTargets: Array<{ ownerId: string; ownerName: string; card: CardInstance }> = [];
    for (const pid of state.playerOrder) {
      if (pid === effect.playerId) continue;
      const opp = state.players[pid];
      if (!opp) continue;
      for (const card of opp.magicZone) {
        oppMagicTargets.push({ ownerId: pid, ownerName: opp.name, card });
      }
    }
    if (oppMagicTargets.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: ฝ่ายตรงข้ามไม่มีการ์ดบน Magic Zone ให้ทำลาย`,
            actorId: plan.actorId
          }
        ]
      };
    }

    const destroyEntry = (entry: { ownerId: string; ownerName: string; card: CardInstance }): GameState | null => {
      const targeting = preventTargeting(state, plan.actorId, entry.card.instanceId, 'Magic', 'หุ่นยนต์');
      if (targeting.prevented) {
        return {
          ...targeting.state,
          eventLog: [
            ...targeting.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_PREVENTED',
              description: `${sourceName}: "${entry.card.card.name}" ไม่สามารถตกเป็นเป้าความสามารถได้`,
              actorId: plan.actorId
            }
          ]
        };
      }
      const destroyed = moveCardBetweenZones(state, {
        instanceId: entry.card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(entry.card),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: sourceName
      });
      if (!destroyed.ok) return null;
      return recomputeContinuousEffects({
        ...destroyed.state,
        eventLog: [
          ...destroyed.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'CARD_DESTROYED',
            description: `${sourceName}: ทำลาย "${entry.card.card.name}" บน Magic Zone ของ ${entry.ownerName} ลงนรก`,
            actorId: plan.actorId
          }
        ]
      });
    };

    if (effect.targetId) {
      const matched = oppMagicTargets.find(entry => entry.card.instanceId === effect.targetId);
      if (!matched) return null;
      return destroyEntry(matched);
    }

    if (oppMagicTargets.length === 1) {
      return destroyEntry(oppMagicTargets[0]);
    }

    if (state.pendingModalChoice || state.pendingHellChoice || state.pendingDeckChoice) {
      return destroyEntry(oppMagicTargets[0]);
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = oppMagicTargets.map((entry, idx) => {
      const optionIndex = idx + 1;
      optionCardIds[optionIndex] = entry.card.instanceId;
      return {
        index: optionIndex,
        label: `ทำลาย "${entry.card.card.name}" (${entry.ownerName})`,
        legal: true
      };
    });
    options.push({
      index: oppMagicTargets.length + 1,
      label: 'ไม่ทำลาย (ข้าม)',
      legal: true
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_049_DESTROY_OPPONENT_MAGIC',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: effect.sourceInstanceId,
        sourceCardName: sourceName,
        promptLabel: `${sourceName}: เลือกทำลายการ์ดบน Magic Zone ฝ่ายตรงข้าม 1 ใบ`,
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  cc03_049_attack_discard2_wake: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_049_attack_discard2_wake') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const hostAvatar = player.avatarZone.find(av =>
      av.attachedInstances.some(att => att.instanceId === effect.sourceInstanceId)
    );
    if (!hostAvatar || isCardAbilitiesBlanked(hostAvatar, state.turnNumber)) return null;
    if (state.battleContext?.attackerInstanceId !== hostAvatar.instanceId) return null;
    const discardIds = effect.discardInstanceIds ?? [];
    if (discardIds.length !== 2 || new Set(discardIds).size !== 2) return null;
    const discardCards = discardIds.map(id => player.hand.find(c => c.instanceId === id));
    if (discardCards.some(c => !c)) return null;

    let next = state;
    for (const card of discardCards as CardInstance[]) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'PLAYER_ACTION'
      });
      if (!moved.ok) return null;
      next = moved.state;
    }

    const postPlayer = next.players[effect.playerId];
    if (!postPlayer) return null;
    const updatedHost = postPlayer.avatarZone.find(av => av.instanceId === hostAvatar.instanceId);
    if (!updatedHost) return null;
    const readySuppressed = updatedHost.readySuppressTurn !== undefined && updatedHost.readySuppressTurn >= next.turnNumber;
    return {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(av =>
            av.instanceId === hostAvatar.instanceId && !readySuppressed
              ? { ...av, isRested: false }
              : av
          )
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: readySuppressed
            ? `แคนเซอร์บลาสเตอร์: ทิ้งการ์ดบนมือ 2 ใบ แต่ "${hostAvatar.card.name}" ติดสถานะไม่สามารถเปลี่ยนเป็นสภาพตื่นได้`
            : `แคนเซอร์บลาสเตอร์: ทิ้งการ์ดบนมือ 2 ใบ — เปลี่ยนสภาพ "${hostAvatar.card.name}" เป็นสภาพตื่น`,
          actorId: plan.actorId
        }
      ]
    };
  },
  kd04_017_micro_plaza_search: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_017_micro_plaza_search') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const discardCard = effect.discardInstanceId
      ? player.hand.find(card => card.instanceId === effect.discardInstanceId)
      : player.hand[0];
    if (!discardCard) return null;

    const discarded = moveCardBetweenZones(state, {
      instanceId: discardCard.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(discardCard),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!discarded.ok) return null;
    let next = discarded.state;
    const curPlayer = next.players[effect.playerId];
    if (!curPlayer) return null;

    const matches = curPlayer.deck.filter(card => card.card.type === 'Magic' && card.card.subtype === 'Modification');
    const sourceName = (effect.sourceInstanceId ? findAnyCardInState(state, effect.sourceInstanceId)?.card.name : undefined) ?? 'Micro Plaza สะพานพลาสติก';

    if (effect.deckTargetId) {
      const chosen = matches.find(card => card.instanceId === effect.deckTargetId);
      if (!chosen) return null;
      const moved = moveCardBetweenZones(next, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(chosen),
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      const postPlayer = next.players[effect.playerId];
      const shuffledDeck = shuffleCardsDeterministic(
        postPlayer.deck,
        `${next.id}:${next.turnNumber}:${next.stateRevision ?? 0}:${next.eventLog.length}:kd04-017-search:${effect.playerId}`
      );
      const baseSeq = next.gameEvents?.length ?? 0;
      return recomputeContinuousEffects(appendGameEvents({
        ...next,
        players: { ...next.players, [effect.playerId]: { ...postPlayer, deck: shuffledDeck } },
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'DECK_SEARCH',
            description: `${sourceName}: ทิ้ง "${discardCard.card.name}" — ค้นหา Modification Magic "${chosen.card.name}" ขึ้นมือแล้วสับ Deck`,
            actorId: plan.actorId
          }
        ]
      }, [
        {
          type: 'DECK_SEARCHED',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          destination: 'hand',
          instanceId: chosen.instanceId,
          found: true,
          eventId: `${next.id}:${baseSeq}:kd04-017-search`
        },
        {
          type: 'DECK_SHUFFLED',
          playerId: effect.playerId,
          cardCount: shuffledDeck.length,
          eventId: `${next.id}:${baseSeq + 1}:kd04-017-shuffle`
        }
      ]));
    }

    if (matches.length === 0) {
      const shuffledDeck = shuffleCardsDeterministic(
        curPlayer.deck,
        `${next.id}:${next.turnNumber}:${next.stateRevision ?? 0}:${next.eventLog.length}:kd04-017-empty:${effect.playerId}`
      );
      const baseSeq = next.gameEvents?.length ?? 0;
      const events: import('./gameEvents').GameEvent[] = [
        {
          type: 'DECK_SEARCHED',
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          destination: 'hand',
          found: false,
          eventId: `${next.id}:${baseSeq}:kd04-017-search-none`
        }
      ];
      if (shuffledDeck.length > 0) {
        events.push({
          type: 'DECK_SHUFFLED',
          playerId: effect.playerId,
          cardCount: shuffledDeck.length,
          eventId: `${next.id}:${baseSeq + 1}:kd04-017-shuffle-none`
        });
      }
      return recomputeContinuousEffects(appendGameEvents({
        ...next,
        players: { ...next.players, [effect.playerId]: { ...curPlayer, deck: shuffledDeck } },
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'DECK_SEARCH',
            description: `${sourceName}: ทิ้ง "${discardCard.card.name}" — ไม่พบ Modification Magic ใน Deck จึงสับ Deck`,
            actorId: plan.actorId
          }
        ]
      }, events));
    }

    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return recomputeContinuousEffects({
      ...next,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: matches.map(card => card.instanceId),
        minSelect: 0,
        maxSelect: 1,
        destination: 'hand',
        unselectedDeckPosition: 'shuffle',
        scoutSourceName: `${sourceName} (เลือก Modification Magic 1 ใบขึ้นมือ)`,
        expectedRevision
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'DECK_SEARCH',
          description: `${sourceName}: ทิ้ง "${discardCard.card.name}" — เปิดค้นหา Modification Magic จาก Deck`,
          actorId: plan.actorId
        }
      ]
    });
  },
  kd04_004_proto_migraine_evolve: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_004_proto_migraine_evolve') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!sourceAvatar || isCardAbilitiesBlanked(sourceAvatar, state.turnNumber)) return state;
    const candidates = player.deck.filter(isExactMigraineAvatar);
    if (candidates.length === 0) return state;

    if (effect.deckTargetId) {
      const chosen = candidates.find(card => card.instanceId === effect.deckTargetId);
      if (!chosen) return null;
      const evolved = evolveAvatarWithModTransfer(state, {
        playerId: effect.playerId,
        actorId: plan.actorId,
        sourceAvatarId: sourceAvatar.instanceId,
        targetSourceZone: 'deck',
        targetInstanceId: chosen.instanceId,
        shuffleDeckAfter: true,
        summonWithJuti: true,
        seedLabel: 'kd04-004-evolve',
        sourceAbilityName: sourceAvatar.card.name
      });
      return evolved.ok ? evolved.state : null;
    }

    if (state.pendingModalChoice || state.pendingHellChoice || state.pendingDeckChoice) {
      return state;
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const modCount = sourceAvatar.attachedInstances.length;
    const modNote = modCount > 0 ? ` (โอนย้ายการ์ดสวมใส่ ${modCount} ใบ)` : '';
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'KD04_004_EVOLVE_MIGRAINE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: sourceAvatar.instanceId,
        sourceCardName: sourceAvatar.card.name,
        promptLabel: `${sourceAvatar.card.name}: ทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้สำเร็จ — ส่งการ์ดนี้ลงนรกเพื่ออัญเชิญ จุติ "หุ่นนักรบผู้กล้า : ไมเกรน" จาก Deck หรือไม่?`,
        options: [
          {
            index: 1,
            label: `วิวัฒนาการ: ส่งลงนรก → จุติ "หุ่นนักรบผู้กล้า : ไมเกรน" จาก Deck${modNote}`,
            legal: true
          },
          {
            index: 2,
            label: `ไม่ใช้ความสามารถ (เก็บ "${sourceAvatar.card.name}" ไว้บนสนาม)`,
            legal: true
          }
        ],
        optionCardIds: { 1: candidates[0].instanceId },
        expectedRevision
      }
    };
  },
  cc03_004_hand_summon_attach_mod: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_004_hand_summon_attach_mod') return null;
    const player = state.players[effect.playerId];
    const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    if (!player || activePlayerId === effect.playerId || getRemainingAvatarSlots(player) <= 0) return null;
    const postdrome = player.hand.find(card => card.instanceId === effect.sourceInstanceId && card.card.type === 'Avatar');
    if (!postdrome) return null;
    if (validateAvatarSummonRules(state, effect.playerId, postdrome, { fromZone: 'hand', viaSourceCardId: postdrome.instanceId }) !== null) {
      return null;
    }

    const summoned = moveCardBetweenZones(state, {
      instanceId: postdrome.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true,
      paidCost: false,
      exactGemPaid: false
    });
    if (!summoned.ok) return null;
    let next = summoned.state;
    const postPlayer = next.players[effect.playerId];
    if (!postPlayer) return null;
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...postPlayer,
          avatarZone: postPlayer.avatarZone.map(card =>
            card.instanceId === postdrome.instanceId ? { ...card, isFaceUp: true, isRested: false } : card
          )
        }
      }
    };
    const summonedAvatar = next.players[effect.playerId].avatarZone.find(av => av.instanceId === postdrome.instanceId);
    if (!summonedAvatar) return null;

    const legalHeroWeaponMods = next.players[effect.playerId].hell.filter(card =>
      isHeroWeaponModification(card) &&
      checkModificationEquip(card.card, summonedAvatar.card, summonedAvatar, effect.playerId).legal
    );

    if (legalHeroWeaponMods.length === 0) {
      return recomputeContinuousEffects({
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'SUMMON',
            description: `${postdrome.card.name}: อัญเชิญจากบนมือลง Avatar Zone ของ ${postPlayer.name} (ไม่มี {mod} "อาวุธหุ่นนักรบผู้กล้า" ในนรก)`,
            actorId: plan.actorId
          }
        ]
      });
    }

    if (!effect.hellTargetId && legalHeroWeaponMods.length > 1) {
      const choice = beginHellChoice(next, {
        effectKind: 'equip_from_hell_to_self',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        count: 1,
        cardType: 'Magic',
        magicSubtype: 'Modification',
        names: [
          { value: 'อาวุธหุ่นนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' },
          { value: 'อาวุธนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' }
        ],
        destination: 'attach_to_avatar',
        attachHostInstanceId: summonedAvatar.instanceId
      });
      if (choice.ok) {
        return recomputeContinuousEffects({
          ...choice.state,
          eventLog: [
            ...choice.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'SUMMON',
              description: `${postdrome.card.name}: อัญเชิญจากบนมือลง Avatar Zone ของ ${postPlayer.name} — เลือก {mod} "อาวุธหุ่นนักรบผู้กล้า" จากนรก 1 ใบมาสวมใส่`,
              actorId: plan.actorId
            }
          ]
        });
      }
    }

    const chosenMod = effect.hellTargetId
      ? legalHeroWeaponMods.find(card => card.instanceId === effect.hellTargetId)
      : legalHeroWeaponMods[0];
    if (!chosenMod) return null;
    const attachedMod: CardInstance = {
      ...chosenMod,
      controllerId: effect.playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const latestPlayer = next.players[effect.playerId];
    return recomputeContinuousEffects({
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...latestPlayer,
          hell: latestPlayer.hell.filter(card => card.instanceId !== chosenMod.instanceId),
          avatarZone: latestPlayer.avatarZone.map(av =>
            av.instanceId === summonedAvatar.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, attachedMod] }
              : av
          )
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'SUMMON',
          description: `${postdrome.card.name}: อัญเชิญจากบนมือลง Avatar Zone และสวมใส่ "${chosenMod.card.name}" จากนรก`,
          actorId: plan.actorId
        }
      ]
    });
  },
  cc03_004_battle_start_evolve: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_004_battle_start_evolve') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!sourceAvatar || isCardAbilitiesBlanked(sourceAvatar, state.turnNumber)) return state;
    const { currentPower, candidates } = findEligiblePostdromeBattleTargets(state, effect.playerId, sourceAvatar);
    if (currentPower < 6 || candidates.length === 0) return state;

    if (effect.hellTargetId) {
      const chosen = candidates.find(card => card.instanceId === effect.hellTargetId);
      if (!chosen) return null;
      const evolved = evolveAvatarWithModTransfer(state, {
        playerId: effect.playerId,
        actorId: plan.actorId,
        sourceAvatarId: sourceAvatar.instanceId,
        targetSourceZone: 'hell',
        targetInstanceId: chosen.instanceId,
        shuffleDeckAfter: false,
        summonWithJuti: false,
        seedLabel: 'cc03-004-battle-evolve',
        sourceAbilityName: sourceAvatar.card.name
      });
      return evolved.ok ? evolved.state : null;
    }

    if (state.pendingModalChoice || state.pendingHellChoice || state.pendingDeckChoice) {
      return state;
    }

    const sortedCandidates = [...candidates].sort((a, b) =>
      (b.card.power ?? 0) - (a.card.power ?? 0) || (b.card.cost ?? 0) - (a.card.cost ?? 0)
    );
    const modCount = sourceAvatar.attachedInstances.length;
    const modNote = modCount > 0 ? ` + โอนย้ายการ์ดสวมใส่ ${modCount} ใบ` : '';
    const optionCardIds: Record<number, string> = {};
    const options = sortedCandidates.map((cand, idx) => {
      const optionIndex = idx + 1;
      optionCardIds[optionIndex] = cand.instanceId;
      return {
        index: optionIndex,
        label: `อัญเชิญ "${cand.card.name}" (POWER ${cand.card.power}) จากนรก${modNote}`,
        legal: true
      };
    });
    options.push({
      index: sortedCandidates.length + 1,
      label: `ไม่วิวัฒนาการ (เก็บ "${sourceAvatar.card.name}" ไว้บนสนาม)`,
      legal: true
    });

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_004_BATTLE_EVOLVE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: sourceAvatar.instanceId,
        sourceCardName: sourceAvatar.card.name,
        promptLabel: `${sourceAvatar.card.name} (POWER ${currentPower} ≥ 6 — เริ่ม Battle Phase): ส่งการ์ดนี้ลงนรกเพื่ออัญเชิญ Avatar "ไมเกรน" (POWER ตั้งต้น ≤ ${currentPower}) จากนรก`,
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  cc01_045_shop_rule: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_045_shop_rule') return null;
    const caster = state.players[effect.playerId];
    const oppId = state.playerOrder.find(id => id !== effect.playerId && !(state.eliminatedPlayerIds ?? []).includes(id));
    const opp = oppId ? state.players[oppId] : undefined;
    if (!caster || !oppId || !opp) return null;
    if (caster.avatarZone.length === 0 || opp.avatarZone.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_FIZZLED',
            description: 'กฎร้าน: ต้องมี Avatar บน Avatar Zone ทั้ง 2 ฝ่าย — ไม่มีผลใดเกิดขึ้น',
            actorId: plan.actorId
          }
        ]
      };
    }
    const casterBottom = caster.deck.length > 0 ? caster.deck[caster.deck.length - 1] : undefined;
    const oppBottom = opp.deck.length > 0 ? opp.deck[opp.deck.length - 1] : undefined;
    const casterCost = casterBottom?.card.type === 'Avatar' ? casterBottom.card.cost : 0;
    const oppCost = oppBottom?.card.type === 'Avatar' ? oppBottom.card.cost : 0;
    const casterRevealText = casterBottom
      ? `"${casterBottom.card.name}" (${casterBottom.card.type === 'Avatar' ? `Avatar Cost ${casterCost}` : `${casterBottom.card.type} = Cost 0`})`
      : 'ไม่มีการ์ดใน Deck (Cost 0)';
    const oppRevealText = oppBottom
      ? `"${oppBottom.card.name}" (${oppBottom.card.type === 'Avatar' ? `Avatar Cost ${oppCost}` : `${oppBottom.card.type} = Cost 0`})`
      : 'ไม่มีการ์ดใน Deck (Cost 0)';

    if (casterCost === oppCost) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `กฎร้าน: แสดงการ์ดใบล่างสุด — ${caster.name}: ${casterRevealText} vs ${opp.name}: ${oppRevealText} → Cost เท่ากัน (${casterCost}) ไม่มีผลใดเกิดขึ้น`,
            actorId: plan.actorId
          }
        ]
      };
    }

    const winnerId = casterCost > oppCost ? effect.playerId : oppId;
    const loserId = winnerId === effect.playerId ? oppId : effect.playerId;
    const winner = state.players[winnerId];
    const loser = state.players[loserId];
    if (!winner || !loser) return null;

    const opt1Targets = loser.avatarZone.filter(av => !preventTargeting(state, winnerId, av.instanceId, 'Magic').prevented);
    const opt2Targets = state.playerOrder
      .flatMap(pid => state.players[pid]?.avatarZone ?? [])
      .filter(av => !preventTargeting(state, winnerId, av.instanceId, 'Magic').prevented);

    if (opt1Targets.length === 0 && opt2Targets.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `กฎร้าน: ${winner.name} ชนะการเทียบ Cost (${Math.max(casterCost, oppCost)} vs ${Math.min(casterCost, oppCost)}) แต่ไม่มี Avatar ที่เลือกเป็นเป้าหมายได้`,
            actorId: winnerId
          }
        ]
      };
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `กฎร้าน: แสดงการ์ดใบล่างสุด — ${caster.name}: ${casterRevealText} vs ${opp.name}: ${oppRevealText} → ${winner.name} Cost มากกว่า ได้สิทธิ์เลือกปฏิบัติ`,
          actorId: winnerId
        }
      ],
      pendingModalChoice: {
        kind: 'CC01_045_SHOP_RULE_MODE',
        playerId: winnerId,
        actorId: winnerId,
        authorizedViewerId: winnerId,
        ...(effect.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId } : {}),
        sourceCardName: 'กฎร้าน',
        promptLabel: `กฎร้าน — ${caster.name}: ${casterRevealText} vs ${opp.name}: ${oppRevealText} → ${winner.name} ได้สิทธิ์เลือกปฏิบัติ:`,
        options: [
          {
            index: 1,
            label: '1) ส่ง Avatar 1 ใบ บน Avatar Zone ฝ่ายตรงข้าม ลงนรก',
            legal: opt1Targets.length > 0,
            ...(opt1Targets.length === 0 ? { unavailableReason: 'ไม่มี Avatar ฝ่ายตรงข้ามที่เลือกได้' } : {})
          },
          {
            index: 2,
            label: '2) นำ Avatar 1 ใบ บนสนามกลับเข้า Deck เจ้าของ แล้วสับ',
            legal: opt2Targets.length > 0,
            ...(opt2Targets.length === 0 ? { unavailableReason: 'ไม่มี Avatar บนสนามที่เลือกได้' } : {})
          }
        ],
        expectedRevision
      }
    };
  },
  kd04_001_critical_migraine_modal: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_001_critical_migraine_modal') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    const banishIds = effect.banishInstanceIds ?? [];
    if (banishIds.length !== 3 || new Set(banishIds).size !== 3) return null;

    const banishCards: CardInstance[] = [];
    const seenNormalizedNames = new Set<string>();
    for (const id of banishIds) {
      const card = player.hell.find(c => c.instanceId === id);
      if (!card || card.card.type !== 'Avatar' || !cardMatchesName(card, 'ไมเกรน', false)) return null;
      const normName = normalizeCardNameText(card.nameOverride ?? card.card.name);
      if (seenNormalizedNames.has(normName)) return null;
      seenNormalizedNames.add(normName);
      banishCards.push(card);
    }

    let next = state;
    for (const card of banishCards) {
      const exiled = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'darkDimension',
        destinationPlayerId: getOriginalOwnerId(card),
        effectMove: true,
        cause: 'PLAYER_ACTION',
        sourceCardName: source.card.name
      });
      if (!exiled.ok) return null;
      next = exiled.state;
    }

    const updatedPlayer = next.players[effect.playerId];
    const updatedSource = updatedPlayer?.avatarZone.find(av => av.instanceId === source.instanceId);
    if (!updatedPlayer || !updatedSource) return null;

    const legalMods = updatedPlayer.hell.filter(
      c => isHeroWeaponModification(c) && checkModificationEquip(c.card, updatedSource.card, updatedSource, effect.playerId).legal
    );
    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return {
      ...next,
      stateRevision: expectedRevision,
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${source.card.name}: เนรเทศ Avatar "ไมเกรน" ชื่อแตกต่างกัน 3 ใบ (${banishCards.map(c => c.card.name).join(', ')}) — เลือกปฏิบัติ`,
          actorId: plan.actorId
        }
      ],
      pendingModalChoice: {
        kind: 'KD04_001_CRITICAL_MIGRAINE_MODAL',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: updatedSource.instanceId,
        sourceCardName: updatedSource.card.name,
        promptLabel: `${updatedSource.card.name}: เลือกปฏิบัติ 1 อย่าง`,
        options: [
          {
            index: 1,
            label: legalMods.length > 0
              ? `1) เลือก {mod} "อาวุธหุ่นนักรบผู้กล้า" จากนรกได้มากสุด 2 ใบมาสวมใส่ให้ Avatar ใบนี้ (มี ${legalMods.length} ใบ)`
              : '1) เลือก {mod} "อาวุธหุ่นนักรบผู้กล้า" จากนรกได้มากสุด 2 ใบมาสวมใส่ (ไม่มีในนรก — ไม่สวมใส่)',
            legal: true
          },
          {
            index: 2,
            label: '2) ได้รับ "เมื่อทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ : ทำความเสียหายต่อ LIFE Card ฝ่ายตรงข้าม 1 ครั้ง" จนจบเทิร์น',
            legal: true
          }
        ],
        expectedRevision
      }
    };
  },
  kd04_012_grant_battle_all: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_012_grant_battle_all') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const eligible = player.avatarZone.filter(av => cardMatchesName(av, 'ไมเกรน', false));
    if (eligible.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_FIZZLED',
            description: 'สุดยอดท่าไม้ตายผู้กล้า THE END: ไม่มี Avatar "ไมเกรน" บน Avatar Zone ฝ่ายเรา',
            actorId: plan.actorId
          }
        ]
      };
    }

    const grantToAvatar = (target: CardInstance): GameState => ({
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(av =>
            av.instanceId === target.instanceId
              ? { ...av, grantedBattleAllOpponentAvatarsUntilTurnNumber: state.turnNumber }
              : av
          )
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `สุดยอดท่าไม้ตายผู้กล้า THE END: "${target.card.name}" ได้รับความสามารถต่อสู้กับ Avatar ฝ่ายตรงข้ามทุกใบพร้อมกันเมื่อโจมตีจนจบเทิร์น`,
          actorId: plan.actorId
        }
      ]
    });

    if (effect.targetId) {
      const explicit = eligible.find(av => av.instanceId === effect.targetId);
      if (!explicit) return null;
      return grantToAvatar(explicit);
    }
    if (eligible.length === 1) {
      return grantToAvatar(eligible[0]);
    }

    const optionCardIds: Record<number, string> = {};
    const options = eligible.map((av, idx) => {
      const index = idx + 1;
      optionCardIds[index] = av.instanceId;
      return {
        index,
        label: `เลือก "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)})`,
        legal: true
      };
    });
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'KD04_012_TARGET_MIGRAINE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ? { sourceCardInstanceId: effect.sourceInstanceId } : {}),
        sourceCardName: 'สุดยอดท่าไม้ตายผู้กล้า THE END',
        cleanupMagicToHell: true,
        promptLabel: 'สุดยอดท่าไม้ตายผู้กล้า THE END: เลือก Avatar "ไมเกรน" 1 ใบ บน Avatar Zone ฝ่ายเรา',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  kd04_012_hell_exile_attach_mods: ({ state, plan, effect }) => {
    if (effect.kind !== 'kd04_012_hell_exile_attach_mods') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.hell.find(c => c.instanceId === effect.sourceInstanceId);
    if (!source) return null;
    const eligible = player.avatarZone.filter(av => cardMatchesName(av, 'ไมเกรน', false));
    if (eligible.length === 0) return null;

    if (effect.targetId && !eligible.some(av => av.instanceId === effect.targetId)) {
      return null;
    }

    const exiled = moveCardBetweenZones(state, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(source),
      effectMove: true,
      cause: 'PLAYER_ACTION',
      sourceCardName: source.card.name
    });
    if (!exiled.ok) return null;
    const next = exiled.state;
    const postPlayer = next.players[effect.playerId];
    if (!postPlayer) return null;
    const postEligible = postPlayer.avatarZone.filter(av => cardMatchesName(av, 'ไมเกรน', false));
    if (postEligible.length === 0) return next;

    const hostAvatar = effect.targetId
      ? postEligible.find(av => av.instanceId === effect.targetId)
      : postEligible.length === 1
        ? postEligible[0]
        : undefined;

    if (!hostAvatar) {
      const optionCardIds: Record<number, string> = {};
      const options = postEligible.map((av, idx) => {
        const index = idx + 1;
        optionCardIds[index] = av.instanceId;
        return {
          index,
          label: `สวมใส่ให้ "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)})`,
          legal: true
        };
      });
      const expectedRevision = (next.stateRevision ?? 0) + 1;
      return {
        ...next,
        stateRevision: expectedRevision,
        pendingModalChoice: {
          kind: 'KD04_012_TARGET_MIGRAINE',
          playerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: effect.playerId,
          sourceCardInstanceId: source.instanceId,
          sourceCardName: source.card.name,
          hellTargetId: 'EXILE_ATTACH_MODS',
          promptLabel: `${source.card.name}: เลือก Avatar "ไมเกรน" 1 ใบที่จะสวมใส่ {mod} "อาวุธหุ่นนักรบผู้กล้า" จากนรก`,
          options,
          optionCardIds,
          expectedRevision
        }
      };
    }

    const legalMods = postPlayer.hell.filter(
      c => isHeroWeaponModification(c) && checkModificationEquip(c.card, hostAvatar.card, hostAvatar, effect.playerId).legal
    );
    if (legalMods.length === 0) {
      return {
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${source.card.name}: เนรเทศจากนรกแล้ว แต่ไม่มี {mod} "อาวุธหุ่นนักรบผู้กล้า" ที่สวมใส่ได้ในนรก`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const distinctCount = new Set(legalMods.map(c => normalizeCardNameText(c.nameOverride ?? c.card.name))).size;
    const choice = beginHellChoice(next, {
      effectKind: 'equip_from_hell_to_self',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: effect.playerId,
      cardType: 'Magic',
      magicSubtype: 'Modification',
      names: [
        { value: 'อาวุธหุ่นนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' },
        { value: 'อาวุธนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' }
      ],
      destination: 'attach_to_avatar',
      attachHostInstanceId: hostAvatar.instanceId,
      count: 1,
      minSelect: 0,
      maxSelect: distinctCount,
      uniqueNamesOnly: true
    });
    if (!choice.ok) return next;
    return {
      ...choice.state,
      eventLog: [
        ...choice.state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${source.card.name}: เนรเทศจากนรก — เลือก {mod} "อาวุธหุ่นนักรบผู้กล้า" ชื่อแตกต่างกันจากนรกมาสวมใส่ให้ "${hostAvatar.card.name}"`,
          actorId: plan.actorId
        }
      ]
    };
  },
  bt10_031_modal: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_031_modal') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const oppMagicAvatars = player.magicZone.filter(
      c => c.card.type === 'Avatar' && getOriginalOwnerId(c) !== effect.playerId
    );
    const costCard = effect.exileMagicZoneId
      ? oppMagicAvatars.find(c => c.instanceId === effect.exileMagicZoneId)
      : oppMagicAvatars[0];
    if (!costCard) return null;

    const exiled = moveCardBetweenZones(state, {
      instanceId: costCard.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(costCard),
      effectMove: true,
      cause: 'PLAYER_ACTION',
      sourceCardName: 'พี่หน่วงเพชรฆาตโซเชียล'
    });
    if (!exiled.ok) return null;
    const next = exiled.state;
    const postPlayer = next.players[effect.playerId];
    if (!postPlayer) return null;

    const eliminated = new Set(next.eliminatedPlayerIds ?? []);
    const opt1Legal = postPlayer.deck.length > 0;
    const opt2Legal = next.playerOrder
      .filter(pid => pid !== effect.playerId && !eliminated.has(pid))
      .some(pid => (next.players[pid]?.hell ?? []).some(c => c.card.type === 'Avatar'));

    if (!opt1Legal && !opt2Legal) {
      return recomputeContinuousEffects({
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `พี่หน่วงเพชรฆาตโซเชียล: เนรเทศ "${costCard.card.name}" บน Magic Zone แล้ว แต่ไม่มีตัวเลือกที่ปฏิบัติได้`,
            actorId: plan.actorId
          }
        ]
      });
    }

    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return recomputeContinuousEffects({
      ...next,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT10_031_CHOICE',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: effect.sourceInstanceId,
        sourceCardName: 'พี่หน่วงเพชรฆาตโซเชียล',
        promptLabel: 'พี่หน่วงเพชรฆาตโซเชียล: เลือกปฏิบัติ 1 อย่าง',
        options: [
          {
            index: 1,
            label: '1) สอดแนม 5 ใบ นำ "คุณเก่ง", "ทนาย" หรือ "พี่หน่วง" 1 ใบ ขึ้นมือ ที่เหลือเรียงไว้ใต้ Deck',
            legal: opt1Legal,
            ...(opt1Legal ? {} : { unavailableReason: 'ไม่มีการ์ดใน Deck' })
          },
          {
            index: 2,
            label: '2) เลือก Avatar ในนรกฝ่ายตรงข้าม 1 ใบ นำมาไว้บน Magic Zone ฝ่ายเรา',
            legal: opt2Legal,
            ...(opt2Legal ? {} : { unavailableReason: 'ไม่มี Avatar ในนรกฝ่ายตรงข้าม' })
          }
        ],
        expectedRevision
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `พี่หน่วงเพชรฆาตโซเชียล: เนรเทศ "${costCard.card.name}" จาก Magic Zone ฝ่ายเรา — รอเลือกปฏิบัติ`,
          actorId: plan.actorId
        }
      ]
    });
  },
  bt07_027_bgn_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt07_027_bgn_juti') return null;
    const usageKey = `${state.turnNumber}:${effect.playerId}:named_ability:พี่วัฒน์ BGN`;
    if (state.triggerUsage?.includes(usageKey)) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_PREVENTED',
            description: `พี่วัฒน์ BGN: ใช้ความสามารถของ Avatar ชื่อ "พี่วัฒน์ BGN" ครบ 1 ครั้งในเทิร์นนี้แล้ว`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const stamped: GameState = {
      ...state,
      triggerUsage: [...(state.triggerUsage ?? []), usageKey]
    };
    return recomputeContinuousEffects(
      advanceBt07027Resolution(
        stamped,
        effect.playerId,
        effect.sourceInstanceId ?? plan.sourceInstanceId
      )
    );
  },
  bt12_042_juti_equip: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt12_042_juti_equip') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source) return null;

    const scoutCount = Math.min(7, player.deck.length);
    const scouted = player.deck.slice(0, scoutCount);
    const alreadyUsedMod = player.usedMagicTypesThisTurn.has('Modification');
    const foundMod = alreadyUsedMod
      ? undefined
      : scouted.find(
          c =>
            isOneForAllCard(c) &&
            checkModificationEquip(c.card, source.card, source, effect.playerId).legal
        );

    const remainingDeck = foundMod
      ? player.deck.filter(c => c.instanceId !== foundMod.instanceId)
      : [...player.deck];
    const shuffledDeck = shuffleCardsDeterministic(
      remainingDeck,
      `${state.id}:${state.turnNumber}:${state.stateRevision ?? 0}:bt12-042-juti:${source.instanceId}`
    );

    const updatedUsedMagic = new Set(player.usedMagicTypesThisTurn);
    if (foundMod) {
      updatedUsedMagic.add('Modification');
    }

    const updatedAvatarZone = foundMod
      ? player.avatarZone.map(av =>
          av.instanceId === source.instanceId
            ? {
                ...av,
                attachedInstances: [
                  ...av.attachedInstances,
                  {
                    ...foundMod,
                    isFaceUp: true,
                    isRested: false,
                    controllerId: effect.playerId,
                    oneForAllTransfers: 0
                  }
                ]
              }
            : av
        )
      : player.avatarZone;

    let next: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          deck: shuffledDeck,
          avatarZone: updatedAvatarZone,
          usedMagicTypesThisTurn: updatedUsedMagic
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: foundMod
            ? `${source.card.name} จุติ: สอดแนม ${scoutCount} ใบ พบและสวมใส่ "${foundMod.card.name}" (นับเป็นการใช้งาน {mod}) แล้วสับ Deck`
            : `${source.card.name} จุติ: สอดแนม ${scoutCount} ใบ ${alreadyUsedMod ? '(ใช้โควต้า {mod} เทิร์นนี้ไปแล้ว)' : 'ไม่พบ "หนึ่งเดียวเพื่อทุกอย่าง"'} — นำกลับเข้า Deck แล้วสับ`,
          actorId: plan.actorId
        }
      ]
    };

    const emitted: import('./gameEvents').GameEvent[] = [];
    if (scoutCount > 0) {
      emitted.push({
        type: 'DECK_SCOUTED',
        deckOwnerId: effect.playerId,
        viewerId: effect.playerId,
        cardInstanceIds: scouted.map(c => c.instanceId),
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt12-042-scout:${source.instanceId}`
      });
    }
    emitted.push({
      type: 'DECK_SHUFFLED',
      playerId: effect.playerId,
      cardCount: shuffledDeck.length,
      eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + emitted.length}:bt12-042-shuffle:${source.instanceId}`
    });
    next = appendGameEvents(next, emitted);
    return recomputeContinuousEffects(next);
  },
  bt07_061_end_show_bounce: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt07_061_end_show_bounce') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const construct = player.constructZone.find(c => cardMatchesName(c, 'ยานรายการ เถียงทันหน่วง', false));
    if (!construct) return null;
    const targetFound = findAvatar(state, effect.targetId);
    if (!targetFound || !cardMatchesName(targetFound.avatar, 'พี่หน่วง', false)) return null;

    // 1) Pay cost: send "ยานรายการ เถียงทันหน่วง" from our Construct Zone to owner's Hell.
    const paidConstruct = moveCardBetweenZones(state, {
      instanceId: construct.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(construct),
      effectMove: true,
      cause: 'PLAYER_ACTION',
      sourceCardName: 'ขอจบรายการแต่เพียงเท่านี้'
    });
    if (!paidConstruct.ok) return null;

    // 2) Replacement bounce: return "พี่หน่วง" to owner's Hand instead of destruction.
    const bounced = moveCardBetweenZones(paidConstruct.state, {
      instanceId: targetFound.avatar.instanceId,
      actorId: plan.actorId,
      destination: 'hand',
      destinationPlayerId: getOriginalOwnerId(targetFound.avatar),
      effectMove: true,
      cause: 'EFFECT',
      skipExitPrevention: true,
      skipReplacement: true,
      sourceCardName: 'ขอจบรายการแต่เพียงเท่านี้'
    });
    if (!bounced.ok) return null;

    return abortCombatIfParticipantsMissing(
      recomputeContinuousEffects({
        ...bounced.state,
        eventLog: [
          ...bounced.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `ขอจบรายการแต่เพียงเท่านี้: นำ "${construct.card.name}" ลงนรก เพื่อนำ "${targetFound.avatar.card.name}" ขึ้นมือแทนการถูกทำลาย`,
            actorId: plan.actorId
          }
        ]
      })
    );
  },
  cc01_046_zero_base_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_046_zero_base_power') return null;
    const battle = state.battleContext;
    if (!battle || battle.targetType !== 'AVATAR' || !battle.targetInstanceId) return null;
    if (effect.targetId !== battle.attackerInstanceId && effect.targetId !== battle.targetInstanceId) {
      return null;
    }
    const targetFound = findAvatar(state, effect.targetId);
    if (!targetFound) return null;

    const targeting = preventTargeting(state, plan.actorId, targetFound.avatar.instanceId, 'Magic');
    if (targeting.prevented) {
      return {
        ...targeting.state,
        eventLog: [
          ...targeting.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_PREVENTED',
            description: `ขอให้ทั้งตัวมีแต่---: "${targetFound.avatar.card.name}" ไม่สามารถตกเป็นเป้าความสามารถได้`,
            actorId: plan.actorId
          }
        ]
      };
    }

    const baseState = targeting.state;
    const owner = baseState.players[targetFound.playerId];
    if (!owner) return null;
    const sourceModId = `cc01-046-zero:${effect.sourceInstanceId ?? plan.sourceInstanceId ?? 'cc01-046'}:${baseState.gameEvents?.length ?? 0}`;
    const updatedAvatarZone = owner.avatarZone.map(av =>
      av.instanceId === targetFound.avatar.instanceId
        ? {
            ...av,
            layerModifiers: [
              ...av.layerModifiers,
              {
                layer: 1 as const,
                powerMod: 0,
                basePowerSet: 0,
                sourceCardId: sourceModId,
                expiresAt: 'END_OF_BATTLE_PHASE' as const
              }
            ]
          }
        : av
    );

    let next: GameState = recomputeContinuousEffects({
      ...baseState,
      players: {
        ...baseState.players,
        [targetFound.playerId]: {
          ...owner,
          avatarZone: updatedAvatarZone
        }
      }
    });

    if (next.battleContext && next.battleContext.attackerInstanceId === targetFound.avatar.instanceId) {
      const updatedAttacker = next.players[targetFound.playerId]?.avatarZone.find(
        av => av.instanceId === targetFound.avatar.instanceId
      );
      if (updatedAttacker) {
        next = {
          ...next,
          battleContext: {
            ...next.battleContext,
            snapshotPower: calculateSnapshotPower(updatedAttacker)
          }
        };
      }
    }

    return {
      ...next,
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `ขอให้ทั้งตัวมีแต่---: ปรับ POWER ตั้งต้นของ "${targetFound.avatar.card.name}" เป็น 0 จนจบ Battle Phase`,
          actorId: plan.actorId
        }
      ]
    };
  },
  bt02_043_rps_destroy: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt02_043_rps_destroy') return null;
    const eliminated = new Set(state.eliminatedPlayerIds ?? []);
    const opponentId = state.playerOrder.find(pid => pid !== effect.playerId && !eliminated.has(pid));
    if (!opponentId) return null;

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT02_043_RPS_CASTER',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId
          ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId }
          : {}),
        sourceCardName: 'ฉุบสั่งตาย',
        cleanupMagicToHell: true,
        rpsCasterId: effect.playerId,
        rpsOpponentId: opponentId,
        rpsRound: 1,
        promptLabel: 'ฉุบสั่งตาย (รอบที่ 1): เลือกเป่ายิ้งฉุบกับฝ่ายตรงข้าม',
        options: [
          { index: 1, label: '✊ ค้อน (Rock)', legal: true },
          { index: 2, label: '✌️ กรรไกร (Scissors)', legal: true },
          { index: 3, label: '🖐️ กระดาษ (Paper)', legal: true }
        ],
        expectedRevision
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `ฉุบสั่งตาย: เริ่มเป่ายิ้งฉุบกับ ${state.players[opponentId]?.name ?? opponentId}`,
          actorId: plan.actorId
        }
      ]
    };
  },
  cc03_001_shiva_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_001_shiva_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (getRemainingAvatarSlots(player) <= 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: 'พระอิศวร ผู้เมตตา (จุติ): Avatar Zone เต็ม — ไม่สามารถอัญเชิญ "พระนารายณ์ ผู้คุ้มครอง" ได้',
            actorId: plan.actorId
          }
        ]
      };
    }

    const isEligibleNarai = (card: CardInstance, fromZone: 'hand' | 'deck') =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'พระนารายณ์ ผู้คุ้มครอง', true) &&
      validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) === null &&
      validateAvatarSummonRules(state, effect.playerId, card, { fromZone }) === null;

    const handCandidates = player.hand.filter(c => isEligibleNarai(c, 'hand'));
    const deckCandidates = player.deck.filter(c => isEligibleNarai(c, 'deck'));

    const executeNaraiSummon = (baseState: GameState, target: CardInstance, fromZone: 'hand' | 'deck'): GameState | null => {
      const moved = moveCardBetweenZones(baseState, {
        instanceId: target.instanceId,
        actorId: plan.actorId,
        destination: 'avatarZone',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      let next = moved.state;
      const pAfter = next.players[effect.playerId];
      if (!pAfter) return null;

      let nextDeck = pAfter.deck;
      const events: import('./gameEvents').GameEvent[] = [
        {
          type: 'AVATAR_SUMMONED',
          instanceId: target.instanceId,
          playerId: effect.playerId,
          paidCost: false,
          eventId: `${baseState.id}:${baseState.gameEvents?.length ?? 0}:cc03-001-juti-summon:${target.instanceId}`
        }
      ];
      if (fromZone === 'deck' && nextDeck.length > 0) {
        nextDeck = shuffleCardsDeterministic(
          nextDeck,
          `${next.id}:${next.turnNumber}:${next.stateRevision ?? 0}:cc03-001-juti:${target.instanceId}`
        );
        events.push({
          type: 'DECK_SHUFFLED',
          playerId: effect.playerId,
          cardCount: nextDeck.length,
          eventId: `${baseState.id}:${(baseState.gameEvents?.length ?? 0) + 1}:cc03-001-juti-shuffle:${target.instanceId}`
        });
      }

      const shieldId = `cc03-001-juti-shield:${target.instanceId}:t${next.turnNumber}`;
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...pAfter,
            deck: nextDeck,
            avatarZone: pAfter.avatarZone.map(av =>
              av.instanceId === target.instanceId
                ? {
                    ...av,
                    isFaceUp: true,
                    isRested: false,
                    summonedByCardName: 'พระอิศวร ผู้เมตตา',
                    preventionShields: [
                      ...(av.preventionShields ?? []).filter(s => s.id !== shieldId),
                      {
                        id: shieldId,
                        kind: 'DESTRUCTION' as const,
                        condition: { effectOnly: true },
                        expiresAt: 'END_OF_TURN' as const
                      }
                    ]
                  }
                : av
            )
          }
        },
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `พระอิศวร ผู้เมตตา (จุติ): อัญเชิญ "${target.card.name}" จาก${fromZone === 'hand' ? 'มือ' : ' Deck และสับ Deck'} — ไม่ถูกทำลายจากความสามารถการ์ดจนจบเทิร์น`,
            actorId: plan.actorId
          }
        ]
      };
      next = appendGameEvents(next, events);
      return recomputeContinuousEffects(next);
    };

    if (effect.summonTargetId) {
      const handMatch = handCandidates.find(c => c.instanceId === effect.summonTargetId);
      if (handMatch) return executeNaraiSummon(state, handMatch, 'hand');
      const deckMatch = deckCandidates.find(c => c.instanceId === effect.summonTargetId);
      if (deckMatch) return executeNaraiSummon(state, deckMatch, 'deck');
      return null;
    }

    if (handCandidates.length === 0 && deckCandidates.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: 'พระอิศวร ผู้เมตตา (จุติ): ไม่พบ "พระนารายณ์ ผู้คุ้มครอง" บนมือหรือใน Deck',
            actorId: plan.actorId
          }
        ]
      };
    }

    if (handCandidates.length > 0 && deckCandidates.length === 0) {
      return executeNaraiSummon(state, handCandidates[0], 'hand');
    }
    if (deckCandidates.length > 0 && handCandidates.length === 0) {
      return executeNaraiSummon(state, deckCandidates[0], 'deck');
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_001_SUMMON_NARAI',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId
          ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId }
          : {}),
        sourceCardName: 'พระอิศวร ผู้เมตตา',
        promptLabel: 'พระอิศวร ผู้เมตตา (จุติ): เลือกอัญเชิญ "พระนารายณ์ ผู้คุ้มครอง" จากบนมือ หรือ จาก Deck',
        options: [
          { index: 1, label: 'อัญเชิญ "พระนารายณ์ ผู้คุ้มครอง" จากบนมือ', legal: true },
          { index: 2, label: 'อัญเชิญ "พระนารายณ์ ผู้คุ้มครอง" จาก Deck (แล้วสับ Deck)', legal: true }
        ],
        optionCardIds: {
          1: handCandidates[0].instanceId,
          2: deckCandidates[0].instanceId
        },
        expectedRevision
      }
    };
  },
  cc03_001_shiva_destroy_and_buff: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_001_shiva_destroy_and_buff') return null;
    const player = state.players[effect.playerId];
    const source = player?.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!player || !source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    const hasLinkedNarai = player.avatarZone.some(
      av => av.instanceId !== source.instanceId && cardMatchesName(av, 'พระนารายณ์ ผู้คุ้มครอง', false)
    );
    if (!hasLinkedNarai) return null;

    const sourceSymbol = calculateEffectiveSymbol(source) ?? source.card.symbol ?? undefined;
    const eliminated = new Set(state.eliminatedPlayerIds ?? []);
    const fieldTargets: Array<{ card: CardInstance; zoneLabel: string; controllerName: string }> = [];
    for (const pid of state.playerOrder) {
      if (eliminated.has(pid)) continue;
      const p = state.players[pid];
      if (!p) continue;
      for (const av of p.avatarZone) {
        if (!preventTargeting(state, effect.playerId, av.instanceId, 'Avatar', sourceSymbol).prevented) {
          fieldTargets.push({ card: av, zoneLabel: 'Avatar', controllerName: p.name });
        }
      }
      for (const ct of p.constructZone) {
        if (!preventTargeting(state, effect.playerId, ct.instanceId, 'Avatar', sourceSymbol).prevented) {
          fieldTargets.push({ card: ct, zoneLabel: 'Construct', controllerName: p.name });
        }
      }
      for (const mg of p.magicZone) {
        if (!preventTargeting(state, effect.playerId, mg.instanceId, 'Avatar', sourceSymbol).prevented) {
          fieldTargets.push({ card: mg, zoneLabel: 'Magic Zone', controllerName: p.name });
        }
      }
    }
    if (
      state.landMagicZone &&
      !preventTargeting(state, effect.playerId, state.landMagicZone.instanceId, 'Avatar', sourceSymbol).prevented
    ) {
      fieldTargets.push({
        card: state.landMagicZone,
        zoneLabel: 'Land Magic',
        controllerName: state.players[state.landMagicZone.controllerId]?.name ?? 'สนามกลาง'
      });
    }
    if (fieldTargets.length === 0) return null;

    if (effect.destroyTargetId) {
      const targetEntry = fieldTargets.find(t => t.card.instanceId === effect.destroyTargetId);
      if (!targetEntry) return null;
      const moved = moveCardBetweenZones(state, {
        instanceId: targetEntry.card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(targetEntry.card),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: source.card.name,
        preventionContext: { sourceCardType: 'Avatar', ...(sourceSymbol ? { sourceCardSymbol: sourceSymbol } : {}) }
      });
      if (!moved.ok) return null;
      let next = recomputeContinuousEffects(moved.state);
      const otherOwnAvatars = (next.players[effect.playerId]?.avatarZone ?? []).filter(
        av => av.instanceId !== source.instanceId && !preventTargeting(next, effect.playerId, av.instanceId, 'Avatar', sourceSymbol).prevented
      );
      if (effect.buffTargetId === 'NONE' || otherOwnAvatars.length === 0) {
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร ผู้เมตตา: ทำลาย "${targetEntry.card.nameOverride ?? targetEntry.card.card.name}"`,
              actorId: plan.actorId
            }
          ]
        };
      }
      if (effect.buffTargetId) {
        const buffAvatar = otherOwnAvatars.find(av => av.instanceId === effect.buffTargetId);
        if (!buffAvatar) return null;
        const pAfter = next.players[effect.playerId];
        next = recomputeContinuousEffects({
          ...next,
          players: {
            ...next.players,
            [effect.playerId]: {
              ...pAfter,
              avatarZone: pAfter.avatarZone.map(av =>
                av.instanceId === buffAvatar.instanceId
                  ? {
                      ...av,
                      layerModifiers: [
                        ...av.layerModifiers,
                        {
                          layer: 2 as const,
                          powerMod: 2,
                          sourceCardId: `cc03-001-buff:${source.instanceId}:t${next.turnNumber}`,
                          expiresAt: 'END_OF_TURN' as const
                        }
                      ]
                    }
                  : av
              )
            }
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร ผู้เมตตา: ทำลาย "${targetEntry.card.nameOverride ?? targetEntry.card.card.name}" และเพิ่ม POWER +2 ให้ "${buffAvatar.nameOverride ?? buffAvatar.card.name}" จนจบเทิร์น`,
              actorId: plan.actorId
            }
          ]
        });
        return next;
      }

      const expectedRevision = (next.stateRevision ?? 0) + 1;
      const optionCardIds: Record<number, string> = {};
      const options = otherOwnAvatars.map((av, idx) => {
        const index = idx + 1;
        optionCardIds[index] = av.instanceId;
        return {
          index,
          label: `เพิ่ม POWER +2 ให้ "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)}) จนจบเทิร์น`,
          legal: true
        };
      });
      options.push({ index: otherOwnAvatars.length + 1, label: 'ไม่เลือก (ข้าม)', legal: true });
      return {
        ...next,
        stateRevision: expectedRevision,
        pendingModalChoice: {
          kind: 'CC03_001_BUFF_ALLY',
          playerId: effect.playerId,
          actorId: effect.playerId,
          authorizedViewerId: effect.playerId,
          sourceCardInstanceId: source.instanceId,
          sourceCardName: 'พระอิศวร ผู้เมตตา',
          promptLabel: 'พระอิศวร ผู้เมตตา: สามารถเลือก Avatar ใบอื่นบน Avatar Zone เรา 1 ใบ (POWER +2 จนจบเทิร์น)',
          options,
          optionCardIds,
          expectedRevision
        }
      };
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = fieldTargets.map((entry, idx) => {
      const index = idx + 1;
      optionCardIds[index] = entry.card.instanceId;
      return {
        index,
        label: `ทำลาย "${entry.card.nameOverride ?? entry.card.card.name}" (${entry.zoneLabel} ของ ${entry.controllerName})`,
        legal: true
      };
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_001_DESTROY_TARGET',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: source.instanceId,
        sourceCardName: 'พระอิศวร ผู้เมตตา',
        promptLabel: 'พระอิศวร ผู้เมตตา: เลือกทำลายการ์ดบนสนาม 1 ใบ',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  cc03_003_indra_field_scout: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_003_indra_field_scout') return null;
    const player = state.players[effect.playerId];
    if (!player || player.deck.length === 0) return null;
    const godHellCards = player.hell.filter(c => (c.symbolOverride ?? c.card.symbol ?? '').includes('เทพ'));
    const banishTarget = effect.banishId
      ? godHellCards.find(c => c.instanceId === effect.banishId)
      : godHellCards[0];
    if (!banishTarget) return null;

    const banished = moveCardBetweenZones(state, {
      instanceId: banishTarget.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(banishTarget),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!banished.ok) return null;

    const pAfter = banished.state.players[effect.playerId];
    const scouted = pAfter.deck.slice(0, 3);
    if (scouted.length === 0) return null;
    const selectableIds = scouted
      .filter(c => c.card.type === 'Avatar' && (c.symbolOverride ?? c.card.symbol ?? '').includes('เทพ'))
      .map(c => c.instanceId);
    const expectedRevision = (banished.state.stateRevision ?? 0) + 1;
    const next = appendGameEvents(
      {
        ...banished.state,
        stateRevision: expectedRevision,
        pendingDeckChoice: {
          kind: 'SCOUT' as const,
          deckOwnerId: effect.playerId,
          actorId: plan.actorId,
          authorizedViewerId: effect.playerId,
          candidateInstanceIds: scouted.map(c => c.instanceId),
          selectableInstanceIds: selectableIds,
          minSelect: 0,
          maxSelect: selectableIds.length > 0 ? 1 : 0,
          destination: 'hand' as const,
          unselectedDeckPosition: 'shuffle' as const,
          scoutSourceName: 'พระอินทร์ ผู้ช่วยเหลือ',
          expectedRevision
        },
        eventLog: [
          ...banished.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `พระอินทร์ ผู้ช่วยเหลือ: เนรเทศ "${banishTarget.card.name}" จากนรก → สอดแนม ${scouted.length} ใบ`,
            actorId: plan.actorId
          }
        ]
      },
      [
        {
          type: 'DECK_SCOUTED',
          deckOwnerId: effect.playerId,
          viewerId: effect.playerId,
          cardInstanceIds: scouted.map(c => c.instanceId),
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:cc03-003-scout:${scouted.map(c => c.instanceId).join(',')}`
        }
      ]
    );
    return next;
  },
  cc03_003_indra_hell_end: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_003_indra_hell_end') return null;
    const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    if (state.currentPhase !== 'END' || activePlayerId !== effect.playerId) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const hadGodBattleKill = (player.battleDestroyedOpponentAvatarSymbolsThisTurn ?? []).some(sym => sym.includes('เทพ'));
    if (!hadGodBattleKill) return null;

    const source = player.hell.find(c => c.instanceId === effect.sourceInstanceId);
    if (!source) return null;

    const eligibleTargets = player.hell.filter(
      c =>
        c.instanceId !== source.instanceId &&
        c.card.type === 'Avatar' &&
        (c.symbolOverride ?? c.card.symbol ?? '').includes('เทพ') &&
        !cardMatchesName(c, 'พระอินทร์ ผู้ช่วยเหลือ', true)
    );
    if (eligibleTargets.length === 0) return null;

    // Pay cost: banish source CC03-003 from Hell to Dark Dimension.
    const banished = moveCardBetweenZones(state, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'darkDimension',
      destinationPlayerId: getOriginalOwnerId(source),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!banished.ok) return null;
    let next = banished.state;

    const recoverCard = (currentState: GameState, chosen: CardInstance): GameState | null => {
      const moved = moveCardBetweenZones(currentState, {
        instanceId: chosen.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true,
        cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      let afterRecover = moved.state;

      if (chosen.card.isOnlyOne) {
        const handAfter = afterRecover.players[effect.playerId]?.hand ?? [];
        if (effect.discardTargetId) {
          const discardCard = handAfter.find(c => c.instanceId === effect.discardTargetId);
          if (!discardCard) return null;
          const discarded = moveCardBetweenZones(afterRecover, {
            instanceId: discardCard.instanceId,
            actorId: plan.actorId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(discardCard),
            effectMove: true,
            cause: 'EFFECT'
          });
          if (!discarded.ok) return null;
          afterRecover = appendGameEvents(
            {
              ...discarded.state,
              eventLog: [
                ...discarded.state.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_RESOLVED',
                  description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): นำ "${chosen.card.name}" ({only}) ขึ้นมือ และทิ้ง "${discardCard.card.name}" 1 ใบ`,
                  actorId: plan.actorId
                }
              ]
            },
            [
              {
                type: 'CARD_DISCARDED',
                instanceId: discardCard.instanceId,
                playerId: effect.playerId,
                actorId: plan.actorId,
                eventId: `${state.id}:${state.gameEvents?.length ?? 0}:cc03-003-only-discard:${discardCard.instanceId}`
              }
            ]
          );
          return afterRecover;
        }
        if (handAfter.length > 0) {
          const expectedRevision = (afterRecover.stateRevision ?? 0) + 1;
          const optionCardIds: Record<number, string> = {};
          const options = handAfter.map((c, idx) => {
            const index = idx + 1;
            optionCardIds[index] = c.instanceId;
            return {
              index,
              label: `ทิ้ง "${c.card.name}" (Cost ${c.card.cost} / GEM ${c.card.gem})`,
              legal: true
            };
          });
          return {
            ...afterRecover,
            stateRevision: expectedRevision,
            pendingModalChoice: {
              kind: 'CC03_003_ONLY_DISCARD',
              playerId: effect.playerId,
              actorId: effect.playerId,
              authorizedViewerId: effect.playerId,
              sourceCardInstanceId: source.instanceId,
              sourceCardName: 'พระอินทร์ ผู้ช่วยเหลือ',
              promptLabel: `พระอินทร์ ผู้ช่วยเหลือ: การ์ดที่นำขึ้นมือ ("${chosen.card.name}") เป็น {only} — เลือกทิ้งการ์ดบนมือ 1 ใบ`,
              options,
              optionCardIds,
              expectedRevision
            },
            eventLog: [
              ...afterRecover.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): เนรเทศตัวเอง นำ "${chosen.card.name}" ({only}) ขึ้นมือ — รอเลือกทิ้งการ์ดบนมือ 1 ใบ`,
                actorId: plan.actorId
              }
            ]
          };
        }
      }

      return {
        ...afterRecover,
        eventLog: [
          ...afterRecover.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): เนรเทศตัวเอง นำ "${chosen.card.name}" จากนรกขึ้นมือ`,
            actorId: plan.actorId
          }
        ]
      };
    };

    if (effect.recoverTargetId) {
      const target = eligibleTargets.find(c => c.instanceId === effect.recoverTargetId);
      if (!target) return null;
      return recoverCard(next, target);
    }

    if (eligibleTargets.length === 1) {
      return recoverCard(next, eligibleTargets[0]);
    }

    const expectedRevision = (next.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = eligibleTargets.map((c, idx) => {
      const index = idx + 1;
      optionCardIds[index] = c.instanceId;
      return {
        index,
        label: `นำ "${c.card.name}" ขึ้นมือ${c.card.isOnlyOne ? ' ({only} — ต้องทิ้งมือ 1 ใบ)' : ''}`,
        legal: true
      };
    });
    return {
      ...next,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_003_HELL_RECOVER',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: source.instanceId,
        sourceCardName: 'พระอินทร์ ผู้ช่วยเหลือ',
        promptLabel: 'พระอินทร์ ผู้ช่วยเหลือ (ในนรก): เลือก Avatar {Symbol เทพ} 1 ใบ ในนรกเรา (ไม่ใช่พระอินทร์ ผู้ช่วยเหลือ) ขึ้นมือ',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  bt10_001_ganesha_negate: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_001_ganesha_negate') return null;
    const player = state.players[effect.playerId];
    const source = player?.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!player || !source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    if (!state.reactionWindow) return null;

    const isAvatarOrMagicCard = (card?: CardInstance) =>
      !card || card.card.type === 'Avatar' || card.card.type === 'Magic';

    // Validate opponent's Avatar or Magic ability is on the reaction stack / pending action.
    const rw = state.reactionWindow;
    const chainCopy = [...(rw.chain ?? [])];
    let targetChainIndex = -1;
    let validTargetFound = false;
    for (let i = chainCopy.length - 1; i >= 0; i -= 1) {
      const entry = chainCopy[i];
      if (entry.entryType === 'REACT_MAGIC') {
        if (entry.playerId !== effect.playerId) {
          targetChainIndex = i;
          validTargetFound = true;
          break;
        }
      } else if (!entry.cancelled && entry.controllerId !== effect.playerId) {
        const entryCard = findAnyCardInState(state, entry.sourceCardId);
        if (isAvatarOrMagicCard(entryCard)) {
          targetChainIndex = i;
          validTargetFound = true;
          break;
        }
      }
    }
    if (!validTargetFound) {
      if (rw.pendingReaction && rw.pendingReaction.playerId !== effect.playerId) {
        validTargetFound = true;
      } else if (rw.pendingAction && rw.pendingAction.actorId !== effect.playerId) {
        const pa = rw.pendingAction;
        if (pa.type === 'RESOLVE_MAGIC') {
          validTargetFound = true;
        } else if (
          (pa.type === 'SUMMON_JUTI' || pa.type === 'RESOLVE_ABILITY') &&
          isAvatarOrMagicCard(pa.sourceCard)
        ) {
          validTargetFound = true;
        }
      } else if (
        (rw.trigger.type === 'MAGIC_PLAYED' || rw.trigger.type === 'ABILITY_USED') &&
        rw.trigger.actorId !== effect.playerId
      ) {
        const trigCard = rw.trigger.sourceInstanceId
          ? findAnyCardInState(state, rw.trigger.sourceInstanceId)
          : undefined;
        if (rw.trigger.type === 'MAGIC_PLAYED' || isAvatarOrMagicCard(trigCard)) {
          validTargetFound = true;
        }
      }
    }
    if (!validTargetFound) return null;

    // Cost: sacrifice 1 OTHER {เทพ} Avatar on own Avatar Zone.
    const otherGodAvatars = player.avatarZone.filter(
      av =>
        av.instanceId !== source.instanceId &&
        av.card.type === 'Avatar' &&
        (calculateEffectiveSymbol(av) ?? av.card.symbol ?? '').includes('เทพ')
    );
    const sacrificeTarget = effect.sacrificeAvatarId
      ? otherGodAvatars.find(av => av.instanceId === effect.sacrificeAvatarId)
      : otherGodAvatars[0];
    if (!sacrificeTarget) return null;

    const sacrificed = moveCardBetweenZones(state, {
      instanceId: sacrificeTarget.instanceId,
      actorId: plan.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(sacrificeTarget),
      effectMove: true,
      cause: 'PLAYER_ACTION'
    });
    if (!sacrificed.ok) return null;

    const players = { ...sacrificed.state.players };
    let nextWindow: ReactionWindow | undefined = sacrificed.state.reactionWindow;
    const cancelEvents: import('./gameEvents').GameEvent[] = [];
    const sendCancelledMagicToHell = (magicCard: CardInstance, controllerId: string) => {
      const controller = players[controllerId];
      if (controller) {
        players[controllerId] = {
          ...controller,
          magicZone: controller.magicZone.filter(c => c.instanceId !== magicCard.instanceId)
        };
      }
      const ownerId = getOriginalOwnerId(magicCard);
      const owner = players[ownerId];
      if (owner && !owner.hell.some(c => c.instanceId === magicCard.instanceId)) {
        players[ownerId] = {
          ...owner,
          hell: [...owner.hell, { ...magicCard, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }]
        };
      }
    };

    if (nextWindow) {
      const chain = [...(nextWindow.chain ?? [])];
      if (targetChainIndex >= 0 && targetChainIndex < chain.length) {
        const entry = chain[targetChainIndex];
        if (entry.entryType === 'REACT_MAGIC') {
          chain.splice(targetChainIndex, 1);
          sendCancelledMagicToHell(entry.sourceCard, entry.playerId);
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: entry.sourceCard.instanceId,
            targetKind: 'CHAIN_ENTRY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-001-cancel:${entry.sourceCard.instanceId}`
          });
        } else {
          chain[targetChainIndex] = { ...entry, cancelled: true };
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: entry.sourceCardId,
            targetKind: 'CHAIN_ENTRY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-001-cancel:${entry.sourceCardId}`
          });
        }
        nextWindow = { ...nextWindow, chain };
      } else if (nextWindow.pendingReaction && nextWindow.pendingReaction.playerId !== effect.playerId) {
        sendCancelledMagicToHell(nextWindow.pendingReaction.sourceCard, nextWindow.pendingReaction.playerId);
        cancelEvents.push({
          type: 'ACTION_CANCELLED',
          actorId: effect.playerId,
          targetInstanceId: nextWindow.pendingReaction.sourceCard.instanceId,
          targetKind: 'MAGIC_PLAY',
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-001-cancel:${nextWindow.pendingReaction.sourceCard.instanceId}`
        });
        nextWindow = { ...nextWindow, pendingReaction: undefined, pendingAction: undefined };
      } else if (nextWindow.pendingAction && nextWindow.pendingAction.actorId !== effect.playerId) {
        const pa = nextWindow.pendingAction;
        if (pa.type === 'RESOLVE_MAGIC') {
          sendCancelledMagicToHell(pa.sourceCard, pa.actorId);
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'MAGIC_PLAY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-001-cancel:${pa.sourceCard.instanceId}`
          });
        } else if ('sourceCard' in pa && pa.sourceCard) {
          cancelEvents.push({
            type: 'ACTION_CANCELLED',
            actorId: effect.playerId,
            targetInstanceId: pa.sourceCard.instanceId,
            targetKind: 'ABILITY',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt10-001-cancel:${pa.sourceCard.instanceId}`
          });
        }
        nextWindow = { ...nextWindow, pendingAction: undefined };
      }
      if (
        nextWindow &&
        (nextWindow.chain?.length ?? 0) === 0 &&
        !nextWindow.pendingAction &&
        !nextWindow.pendingReaction
      ) {
        nextWindow = undefined;
      }
    }

    const updated = recomputeContinuousEffects({
      ...sacrificed.state,
      players,
      reactionWindow: nextWindow,
      eventLog: [
        ...sacrificed.state.eventLog,
        {
          timestamp: Date.now(),
          type: 'ACTION_CANCELLED',
          description: `พระพิฆเนศ: เซ่นไหว้ "${sacrificeTarget.nameOverride ?? sacrificeTarget.card.name}" ยกเลิกความสามารถการ์ดของฝ่ายตรงข้าม`,
          actorId: plan.actorId
        }
      ]
    });
    return cancelEvents.length ? appendGameEvents(updated, cancelEvents) : updated;
  },
  bt09_001_shiva_wheelchair_summon: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_001_shiva_wheelchair_summon') return null;
    const player = state.players[effect.playerId];
    if (!player || getRemainingAvatarSlots(player) <= 0) return null;
    const source = player.hand.find(c => c.instanceId === effect.sourceInstanceId);
    if (!source || source.card.type !== 'Avatar') return null;
    if (validateAvatarZone({ avatarZone: [...player.avatarZone, source] }) !== null) return null;
    if (validateAvatarSummonRules(state, effect.playerId, source, { fromZone: 'hand', viaSourceCardId: source.instanceId }) !== null) return null;

    // Summon BT09-001 from hand to own Avatar Zone.
    const moved = moveCardBetweenZones(state, {
      instanceId: source.instanceId,
      actorId: plan.actorId,
      destination: 'avatarZone',
      destinationPlayerId: effect.playerId,
      effectMove: true
    });
    if (!moved.ok) return null;
    let next = appendGameEvents(
      {
        ...moved.state,
        players: {
          ...moved.state.players,
          [effect.playerId]: {
            ...moved.state.players[effect.playerId],
            avatarZone: moved.state.players[effect.playerId].avatarZone.map(av =>
              av.instanceId === source.instanceId
                ? { ...av, isFaceUp: true, isRested: false, summonedByCardName: source.card.name }
                : av
            )
          }
        }
      },
      [
        {
          type: 'AVATAR_SUMMONED',
          instanceId: source.instanceId,
          playerId: effect.playerId,
          paidCost: false,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt09-001-summon:${source.instanceId}`
        }
      ]
    );
    next = recomputeContinuousEffects(next);

    const hellShivas = (next.players[effect.playerId]?.hell ?? []).filter(
      c => c.card.type === 'Avatar' && cardMatchesName(c, 'พระอิศวร', false)
    );
    if (hellShivas.length === 0) {
      return {
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: 'พระอิศวร วีลแชร์: อัญเชิญจากมือลง Avatar Zone (ไม่พบ Avatar "พระอิศวร" ในนรก)',
            actorId: plan.actorId
          }
        ]
      };
    }

    const applyShivaPowerAndDebuff = (currentState: GameState, chosenShiva: CardInstance): GameState | null => {
      const halfBase = Math.floor((chosenShiva.card.power ?? 0) / 2);
      const p = currentState.players[effect.playerId];
      if (!p) return null;
      let updated = recomputeContinuousEffects({
        ...currentState,
        players: {
          ...currentState.players,
          [effect.playerId]: {
            ...p,
            avatarZone: p.avatarZone.map(av =>
              av.instanceId === source.instanceId
                ? {
                    ...av,
                    layerModifiers: [
                      ...av.layerModifiers.filter(m => !m.sourceCardId.startsWith('bt09-001-base-power:')),
                      {
                        layer: 1 as const,
                        powerMod: 0,
                        basePowerSet: halfBase,
                        sourceCardId: `bt09-001-base-power:${source.instanceId}`
                      }
                    ]
                  }
                : av
            )
          }
        }
      });
      const liveWheelchair = updated.players[effect.playerId]?.avatarZone.find(av => av.instanceId === source.instanceId);
      const currentPower = liveWheelchair ? calculateNetPower(liveWheelchair) : halfBase;
      const sourceSymbol = liveWheelchair ? (calculateEffectiveSymbol(liveWheelchair) ?? liveWheelchair.card.symbol ?? undefined) : undefined;
      const eliminated = new Set(updated.eliminatedPlayerIds ?? []);
      const oppAvatars: Array<{ controllerId: string; controllerName: string; avatar: CardInstance }> = [];
      for (const pid of updated.playerOrder) {
        if (pid === effect.playerId || eliminated.has(pid)) continue;
        const opp = updated.players[pid];
        if (!opp) continue;
        for (const av of opp.avatarZone) {
          if (!preventTargeting(updated, effect.playerId, av.instanceId, 'Avatar', sourceSymbol).prevented) {
            oppAvatars.push({ controllerId: pid, controllerName: opp.name, avatar: av });
          }
        }
      }
      if (oppAvatars.length === 0) {
        return {
          ...updated,
          eventLog: [
            ...updated.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร วีลแชร์: ตั้ง POWER ตั้งต้นเป็น ${halfBase} (ครึ่งหนึ่งของ "${chosenShiva.card.name}" POWER ${chosenShiva.card.power}) — ไม่มี Avatar ฝ่ายตรงข้ามให้ลด POWER`,
              actorId: plan.actorId
            }
          ]
        };
      }
      if (effect.debuffTargetId || oppAvatars.length === 1) {
        const chosenOpp = effect.debuffTargetId
          ? oppAvatars.find(e => e.avatar.instanceId === effect.debuffTargetId)
          : oppAvatars[0];
        if (!chosenOpp) return null;
        const oppPlayer = updated.players[chosenOpp.controllerId];
        updated = recomputeContinuousEffects({
          ...updated,
          players: {
            ...updated.players,
            [chosenOpp.controllerId]: {
              ...oppPlayer,
              avatarZone: oppPlayer.avatarZone.map(av =>
                av.instanceId === chosenOpp.avatar.instanceId
                  ? {
                      ...av,
                      layerModifiers: [
                        ...av.layerModifiers,
                        {
                          layer: 2 as const,
                          powerMod: -currentPower,
                          sourceCardId: `bt09-001-debuff:${source.instanceId}`
                        }
                      ]
                    }
                  : av
              )
            }
          },
          eventLog: [
            ...updated.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร วีลแชร์: ตั้ง POWER ตั้งต้นเป็น ${halfBase} (จาก "${chosenShiva.card.name}") และลด POWER "${chosenOpp.avatar.nameOverride ?? chosenOpp.avatar.card.name}" -${currentPower}`,
              actorId: plan.actorId
            }
          ]
        });
        return updated;
      }

      const expectedRevision = (updated.stateRevision ?? 0) + 1;
      const optionCardIds: Record<number, string> = {};
      const options = oppAvatars.map((entry, idx) => {
        const index = idx + 1;
        optionCardIds[index] = entry.avatar.instanceId;
        return {
          index,
          label: `ลด POWER "${entry.avatar.nameOverride ?? entry.avatar.card.name}" (POWER ${calculateNetPower(entry.avatar)}) -${currentPower}`,
          legal: true
        };
      });
      return {
        ...updated,
        stateRevision: expectedRevision,
        pendingModalChoice: {
          kind: 'BT09_001_DEBUFF_TARGET',
          playerId: effect.playerId,
          actorId: effect.playerId,
          authorizedViewerId: effect.playerId,
          sourceCardInstanceId: source.instanceId,
          sourceCardName: 'พระอิศวร วีลแชร์',
          promptLabel: `พระอิศวร วีลแชร์ (POWER ${currentPower}): เลือก Avatar ฝ่ายตรงข้าม 1 ใบ ลด POWER -${currentPower}`,
          options,
          optionCardIds,
          expectedRevision
        }
      };
    };

    if (effect.hellShivaId) {
      const target = hellShivas.find(c => c.instanceId === effect.hellShivaId);
      if (!target) return null;
      return applyShivaPowerAndDebuff(next, target);
    }
    if (hellShivas.length === 1) {
      return applyShivaPowerAndDebuff(next, hellShivas[0]);
    }

    const expectedRevision = (next.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = hellShivas.map((c, idx) => {
      const index = idx + 1;
      optionCardIds[index] = c.instanceId;
      const half = Math.floor((c.card.power ?? 0) / 2);
      return {
        index,
        label: `เลือก "${c.card.name}" (POWER ${c.card.power} → ตั้งต้น ${half})`,
        legal: true
      };
    });
    return {
      ...next,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT09_001_PICK_HELL_SHIVA',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: source.instanceId,
        sourceCardName: 'พระอิศวร วีลแชร์',
        promptLabel: 'พระอิศวร วีลแชร์: เลือก Avatar "พระอิศวร" 1 ใบ ในนรกเรา (POWER ตั้งต้น = ครึ่งหนึ่ง ปัดลง)',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  cc03_042_equivalent_exchange: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc03_042_equivalent_exchange') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const handAvatars = player.hand.filter(c => c.card.type === 'Avatar');
    if (handAvatars.length < 2) return null;

    const resolveExchange = (chosenPair: [CardInstance, CardInstance]): GameState | null => {
      let next = state;
      for (const av of chosenPair) {
        const moved = moveCardBetweenZones(next, {
          instanceId: av.instanceId,
          actorId: plan.actorId,
          destination: 'deck',
          destinationPlayerId: getOriginalOwnerId(av),
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
      const pAfterReturn = next.players[effect.playerId];
      const shuffledDeck = shuffleCardsDeterministic(
        pAfterReturn.deck,
        `${next.id}:${next.turnNumber}:${next.stateRevision ?? 0}:cc03-042:${chosenPair[0].instanceId}:${chosenPair[1].instanceId}`
      );
      next = appendGameEvents(
        {
          ...next,
          players: {
            ...next.players,
            [effect.playerId]: {
              ...pAfterReturn,
              deck: shuffledDeck
            }
          }
        },
        [
          {
            type: 'DECK_SHUFFLED',
            playerId: effect.playerId,
            cardCount: shuffledDeck.length,
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:cc03-042-shuffle:${chosenPair[0].instanceId}:${chosenPair[1].instanceId}`
          }
        ]
      );

      const drawEvents: import('./gameEvents').GameEvent[] = [];
      let drawnCount = 0;
      for (let i = 0; i < 3; i += 1) {
        const topCard = next.players[effect.playerId]?.deck[0];
        if (!topCard) break;
        const drawn = moveCardBetweenZones(next, {
          instanceId: topCard.instanceId,
          actorId: plan.actorId,
          destination: 'hand',
          destinationPlayerId: effect.playerId,
          effectMove: true
        });
        if (!drawn.ok) return null;
        next = drawn.state;
        drawnCount += 1;
        drawEvents.push({
          type: 'CARD_DRAWN',
          instanceId: topCard.instanceId,
          playerId: effect.playerId,
          actorId: plan.actorId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + drawEvents.length + 1}:cc03-042-draw:${i}:${topCard.instanceId}`
        });
        if (next.players[effect.playerId].deck.length === 0) {
          drawEvents.push({
            type: 'PLAYER_DECKED_OUT',
            playerId: effect.playerId,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + drawEvents.length + 2}:cc03-042-deckout`
          });
          break;
        }
      }
      if (drawEvents.length) next = appendGameEvents(next, drawEvents);
      return {
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `กฎการแลกเปลี่ยนที่เท่าเทียม: แสดง Avatar "${chosenPair[0].card.name}" และ "${chosenPair[1].card.name}" นำกลับเข้า Deck สับ Deck แล้วจั่ว ${drawnCount} ใบ`,
            actorId: plan.actorId
          }
        ]
      };
    };

    if (effect.selectedIds && effect.selectedIds.length >= 2) {
      const first = handAvatars.find(c => c.instanceId === effect.selectedIds![0]);
      const second = handAvatars.find(c => c.instanceId === effect.selectedIds![1] && c.instanceId !== first?.instanceId);
      if (!first || !second) return null;
      return resolveExchange([first, second]);
    }

    if (handAvatars.length === 2) {
      return resolveExchange([handAvatars[0], handAvatars[1]]);
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = handAvatars.map((c, idx) => {
      const index = idx + 1;
      optionCardIds[index] = c.instanceId;
      return {
        index,
        label: `แสดง Avatar "${c.card.name}" (Cost ${c.card.cost} / POWER ${c.card.power})`,
        legal: true
      };
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC03_042_SELECT_AVATAR_1',
        playerId: effect.playerId,
        actorId: effect.playerId,
        authorizedViewerId: effect.playerId,
        ...(effect.sourceInstanceId ?? plan.sourceInstanceId
          ? { sourceCardInstanceId: effect.sourceInstanceId ?? plan.sourceInstanceId }
          : {}),
        sourceCardName: 'กฎการแลกเปลี่ยนที่เท่าเทียม',
        cleanupMagicToHell: true,
        promptLabel: 'กฎการแลกเปลี่ยนที่เท่าเทียม (1/2): เลือกแสดงการ์ด Avatar บนมือใบที่ 1 เพื่อนำกลับเข้า Deck',
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  bt06_004_naga_match_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt06_004_naga_match_power') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    const matchingAllies = player.avatarZone.filter(av =>
      av.instanceId !== source.instanceId &&
      av.card.type === 'Avatar' &&
      cardMatchesName(av, 'นาค', false) &&
      avatarHasSymbol(av, 'สัตว์มหัศจรรย์')
    );
    if (matchingAllies.length === 0) return null;
    const anantaPower = calculateNetPower(source);
    const modSourceId = `zz-bt06-004-match-power:${source.instanceId}:t${state.turnNumber}`;
    const matchingIds = new Set(matchingAllies.map(av => av.instanceId));
    let next: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          avatarZone: player.avatarZone.map(av =>
            matchingIds.has(av.instanceId)
              ? {
                  ...av,
                  layerModifiers: [
                    ...av.layerModifiers.filter(m => m.sourceCardId !== modSourceId),
                    {
                      layer: 2 as const,
                      powerMod: 0,
                      powerSet: anantaPower,
                      sourceCardId: modSourceId,
                      expiresAt: 'END_OF_TURN' as const
                    }
                  ]
                }
              : av
          )
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${source.card.name}: ปรับ POWER ของ Avatar "นาค" {สัตว์มหัศจรรย์} ใบอื่น ${matchingAllies.length} ใบให้เท่ากับ ${anantaPower} จนจบเทิร์น`,
          actorId: plan.actorId
        }
      ]
    };
    next = recomputeContinuousEffects(next);
    return next;
  },
  bt07_001_flip_own_life_activate: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt07_001_flip_own_life_activate') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber)) return null;
    const topFaceDownIndex = player.lifeDeck.findIndex(c => !c.isFaceUp);
    if (topFaceDownIndex < 0) return null;
    const flippedCard: CardInstance = {
      ...player.lifeDeck[topFaceDownIndex],
      isFaceUp: true
    };
    const updatedLifeDeck = player.lifeDeck.map((c, idx) =>
      idx === topFaceDownIndex ? flippedCard : c
    );
    const updatedCritical = player.isCritical || updatedLifeDeck.every(c => c.isFaceUp);
    let next: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          lifeDeck: updatedLifeDeck,
          isCritical: updatedCritical
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'LIFE_FLIP',
          description: `${source.card.name}: หงาย LIFE Card ใบบนสุด "${flippedCard.card.name}" และสั่งใช้ความสามารถในเทิร์นนี้ทันที`,
          actorId: plan.actorId
        }
      ]
    };
    next = appendGameEvents(next, [{
      type: 'LIFE_REVEALED',
      instanceId: flippedCard.instanceId,
      playerId: effect.playerId,
      actorId: plan.actorId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt07-001-life:${flippedCard.instanceId}`
    }]);
    next = recomputeContinuousEffects(next);
    if (immediateLifeCardExecutor) {
      const executed = immediateLifeCardExecutor(next, effect.playerId, flippedCard);
      next = executed.state;
      if (executed.logs.length > 0) {
        next = {
          ...next,
          eventLog: [
            ...next.eventLog,
            ...executed.logs.map(description => ({
              timestamp: Date.now(),
              type: 'LIFE_FLIP',
              description,
              actorId: plan.actorId
            }))
          ]
        };
      }
      next = recomputeContinuousEffects(next);
    }
    return next;
  },
  bt05_004_tristan_destroy_field: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt05_004_tristan_destroy_field') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!source || isCardAbilitiesBlanked(source, state.turnNumber) || isAvatarLockedByArthurThisTurn(state, effect.playerId, source)) {
      return state;
    }
    const summonedByKnightAvatar =
      source.summonedByCardType === 'Avatar' &&
      Boolean(source.summonedByCardName && source.summonedByCardName.includes('อัศวินโต๊ะกลม'));
    if (!summonedByKnightAvatar) return state;

    const opponentTargets: Array<{ card: CardInstance; label: string; zone: 'avatarZone' | 'attached' | 'constructZone' | 'magicZone' | 'landMagicZone' }> = [];
    for (const pid of state.playerOrder) {
      if (pid === effect.playerId) continue;
      const opp = state.players[pid];
      if (!opp) continue;
      for (const av of opp.avatarZone) {
        opponentTargets.push({ card: av, label: `[Avatar] ${av.card.name}`, zone: 'avatarZone' });
        for (const att of av.attachedInstances) {
          opponentTargets.push({ card: att, label: `[สวมใส่บน ${av.card.name}] ${att.card.name}`, zone: 'attached' });
        }
      }
      for (const con of opp.constructZone) {
        opponentTargets.push({ card: con, label: `[Construct] ${con.card.name}`, zone: 'constructZone' });
      }
      for (const mag of opp.magicZone) {
        opponentTargets.push({ card: mag, label: `[Magic Zone] ${mag.card.name}`, zone: 'magicZone' });
      }
    }
    if (state.landMagicZone && state.landMagicZone.controllerId !== effect.playerId) {
      opponentTargets.push({
        card: state.landMagicZone,
        label: `[Land Magic] ${state.landMagicZone.card.name}`,
        zone: 'landMagicZone'
      });
    }
    if (opponentTargets.length === 0) return state;

    if (effect.targetId) {
      const match = opponentTargets.find(item => item.card.instanceId === effect.targetId);
      if (!match) return null;
      const moved = moveCardBetweenZones(state, {
        instanceId: match.card.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(match.card),
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: {
          sourceCardType: 'Avatar',
          sourceCardSymbol: calculateEffectiveSymbol(source)
        },
        sourceCardName: source.card.name
      });
      if (!moved.ok) return null;
      return recomputeContinuousEffects(moved.state);
    }

    if (state.pendingModalChoice) return state;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = opponentTargets.map((item, idx) => {
      optionCardIds[idx + 1] = item.card.instanceId;
      return { index: idx + 1, label: item.label, legal: true };
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'BT05_004_TRISTAN_DESTROY',
        actorId: effect.playerId,
        playerId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceInstanceId: source.instanceId,
        sourceCardName: source.card.name,
        promptLabel: `${source.card.name}: ถูกอัญเชิญด้วยความสามารถของ Avatar "อัศวินโต๊ะกลม" — เลือกทำลายการ์ด 1 ใบ บนสนามฝ่ายตรงข้าม`,
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  bt05_014_lancelot_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt05_014_lancelot_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = effect.sourceInstanceId ? findAnyCardInState(state, effect.sourceInstanceId) : undefined;
    const sourceName = source?.card.name ?? 'ลานเซลอต อัศวินโต๊ะกลมแห่งการปฏิวัติ';
    const scoutCount = Math.min(2, player.deck.length);
    if (scoutCount === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: Deck ว่าง — ไม่สามารถสอดแนมได้`,
            actorId: plan.actorId
          }
        ]
      };
    }

    const scouted = player.deck.slice(0, scoutCount);
    const scoutedIds = scouted.map(c => c.instanceId);
    let next = appendGameEvents(state, [{
      type: 'DECK_SCOUTED',
      deckOwnerId: effect.playerId,
      viewerId: plan.actorId,
      cardInstanceIds: scoutedIds,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt05-014-scout:${scoutedIds.join(',')}`
    }]);

    const eligibleKnights = scouted.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'อัศวินโต๊ะกลม', false) &&
      validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) === null &&
      validateAvatarSummonRules(next, effect.playerId, card, { fromZone: 'deck' }) === null
    );

    if (eligibleKnights.length === 0) {
      const shuffledDeck = shuffleCardsDeterministic(
        player.deck,
        `${next.id}:${next.turnNumber}:${next.eventLog.length}:bt05-014-miss:${scoutedIds.join(',')}`
      );
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...next.players[effect.playerId],
            deck: shuffledDeck
          }
        },
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: สอดแนม ${scoutCount} ใบ ไม่พบ Avatar "อัศวินโต๊ะกลม" ที่อัญเชิญได้ — นำการ์ดกลับเข้า Deck แล้วสับ`,
            actorId: plan.actorId
          }
        ]
      };
      return appendGameEvents(next, [{
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: shuffledDeck.length,
        eventId: `${next.id}:${next.gameEvents?.length ?? 0}:bt05-014-miss-shuffle`
      }]);
    }

    const expectedRevision = (next.stateRevision ?? 0) + 1;
    return {
      ...next,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SCOUT',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: scoutedIds,
        selectableInstanceIds: eligibleKnights.map(c => c.instanceId),
        minSelect: 1,
        maxSelect: 1,
        destination: 'avatarZone',
        unselectedDeckPosition: 'shuffle',
        expectedRevision
      },
      pendingChoiceContinuation: {
        kind: 'BT05_014_LANCELOT_POST_SUMMON',
        actorId: plan.actorId,
        playerId: effect.playerId,
        sourceCardName: sourceName
      }
    };
  },
  rm01_006_arthur_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'rm01_006_arthur_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = effect.sourceInstanceId ? findAnyCardInState(state, effect.sourceInstanceId) : undefined;
    const sourceName = source?.card.name ?? 'อาเธอร์ ราชาแห่งอัศวินโต๊ะกลม';

    const swordsInDeck = player.deck.filter(card =>
      card.card.type === 'Magic' &&
      card.card.subtype === 'Modification' &&
      cardMatchesName(card, 'ดาบศักดิ์สิทธิ์', false)
    );
    const knightsInDeck = player.deck.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'อัศวินโต๊ะกลม', false) &&
      validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) === null &&
      validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'deck' }) === null
    );

    if (swordsInDeck.length < 2 || knightsInDeck.length < 1) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: เงื่อนไขจุติไม่ครบ (ต้องการ Modification "ดาบศักดิ์สิทธิ์" 2 ใบใน Deck และ Avatar "อัศวินโต๊ะกลม" ที่อัญเชิญได้ 1 ใบ) — ไม่มีการเปลี่ยนแปลง`,
            actorId: plan.actorId
          }
        ]
      };
    }

    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        candidateInstanceIds: swordsInDeck.map(c => c.instanceId),
        minSelect: 2,
        maxSelect: 2,
        destination: 'hell',
        expectedRevision
      },
      pendingChoiceContinuation: {
        kind: 'RM01_006_ARTHUR_STEP2_SUMMON',
        actorId: plan.actorId,
        playerId: effect.playerId,
        sourceCardName: sourceName
      }
    };
  },
  bt10_057_one_two_two: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt10_057_one_two_two') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    if (state.currentPhase !== 'MAIN') return null;
    if (player.mainPhaseActionTakenOnTurn === state.turnNumber) return null;
    const deck = player.deck.filter(card => card.card.type !== 'Life');
    if (deck.length < 3) return null;

    let next = state;
    for (const card of deck.slice(0, 3)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId,
        actorId: plan.actorId,
        destination: 'hand',
        destinationPlayerId: effect.playerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      const recipient = next.players[effect.playerId];
      next = {
        ...next,
        players: {
          ...next.players,
          [effect.playerId]: {
            ...recipient,
            hand: recipient.hand.map(item =>
              item.instanceId === card.instanceId ? { ...item, isFaceUp: true } : item
            )
          }
        }
      };
    }

    const updatedPlayer = next.players[effect.playerId];
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: {
          ...updatedPlayer,
          skipNextDrawPhase: true,
          noDeckToHandLockOwnTurnsRemaining: 2,
          mainPhaseActionTakenOnTurn: next.turnNumber
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `1 - 2 - 2: จั่วการ์ด 3 ใบ — ติดสถานะห้ามนำการ์ดจาก Deck ขึ้นมือด้วยความสามารถของ Avatar, Magic, Construct และงดจั่วใน Draw Phase ถัดไป (จนจบเทิร์นถัดไปของเรา)`,
          actorId: plan.actorId
        }
      ]
    };
    return recomputeContinuousEffects(next);
  },
  bt01_020_shrine_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt01_020_shrine_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const source = effect.sourceInstanceId ? findAnyCardInState(state, effect.sourceInstanceId) : undefined;
    const sourceName = source?.card.name ?? 'ศาลพระภูมิ';
    const eligibleGhosts = getRemainingAvatarSlots(player) > 0
      ? player.deck.filter(card =>
          card.card.type === 'Avatar' &&
          avatarHasSymbol(card, 'ผี') &&
          validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) === null &&
          validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'deck' }) === null
        )
      : [];
    if (eligibleGhosts.length === 0) {
      const shuffledDeck = shuffleCardsDeterministic(
        player.deck,
        `${state.id}:${state.turnNumber}:${state.eventLog.length}:bt01-020-miss`
      );
      let next: GameState = {
        ...state,
        players: {
          ...state.players,
          [effect.playerId]: { ...player, deck: shuffledDeck }
        },
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: ไม่พบ Avatar symbol ผี ที่อัญเชิญได้ — สับ Deck`,
            actorId: plan.actorId
          }
        ]
      };
      next = appendGameEvents(next, [{
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: shuffledDeck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt01-020-miss-shuffle`
      }]);
      return recomputeContinuousEffects(next);
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        candidateInstanceIds: eligibleGhosts.map(c => c.instanceId),
        minSelect: 1,
        maxSelect: 1,
        destination: 'avatarZone',
        summonWithJuti: false,
        unselectedDeckPosition: 'shuffle',
        expectedRevision
      }
    };
  },
  bt03_044_pee_shrine: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt03_044_pee_shrine') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const source = sourceId ? findAnyCardInState(state, sourceId) : undefined;
    const sourceName = source?.card.name ?? 'เยี่ยวรดศาล';
    const hasHumanCost3 = player.avatarZone.some(
      av => avatarHasSymbol(av, 'คน') && calculateEffectiveCost(av) >= 3
    );
    if (!hasHumanCost3) return null;
    if (getRemainingAvatarSlots(player) <= 0) return null;
    const eligibleGhosts = player.deck.filter(card =>
      card.card.type === 'Avatar' &&
      avatarHasSymbol(card, 'ผี') &&
      calculateEffectiveCost(card) <= 4 &&
      validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) === null &&
      validateAvatarSummonRules(state, effect.playerId, card, { fromZone: 'deck' }) === null
    );
    const hasResolvingMagic = Boolean(
      sourceId && player.magicZone.some(c => c.instanceId === sourceId)
    );
    if (eligibleGhosts.length === 0) {
      const shuffledDeck = shuffleCardsDeterministic(
        player.deck,
        `${state.id}:${state.turnNumber}:${state.eventLog.length}:bt03-044-miss`
      );
      let next: GameState = {
        ...state,
        players: {
          ...state.players,
          [effect.playerId]: { ...player, deck: shuffledDeck }
        }
      };
      next = appendGameEvents(next, [{
        type: 'DECK_SHUFFLED',
        playerId: effect.playerId,
        cardCount: shuffledDeck.length,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt03-044-miss-shuffle`
      }]);
      if (hasResolvingMagic && sourceId) {
        next = cleanupResolvingMagicToHell(next, plan.actorId, sourceId);
      }
      return recomputeContinuousEffects({
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: ไม่พบ Avatar symbol ผี cost ไม่เกิน 4 ที่อัญเชิญได้ — สับ Deck`,
            actorId: plan.actorId
          }
        ]
      });
    }
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: effect.playerId,
        candidateInstanceIds: eligibleGhosts.map(c => c.instanceId),
        minSelect: 1,
        maxSelect: 1,
        destination: 'avatarZone',
        summonWithJuti: true,
        unselectedDeckPosition: 'shuffle',
        expectedRevision
      },
      ...(hasResolvingMagic && sourceId
        ? {
            pendingChoiceContinuation: {
              kind: 'MAGIC_CLEANUP_TO_HELL' as const,
              actorId: plan.actorId,
              sourceCardInstanceId: sourceId
            }
          }
        : {})
    };
  },
  cc01_007_end_street_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_007_end_street_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!sourceAvatar) return null;
    const usedIds = new Set<string>();
    const picked: CardInstance[] = [];
    for (const query of ['กุ่ย', 'ฮอล', 'นาย'] as const) {
      const exact = player.hell.find(
        card =>
          card.card.type === 'Avatar' &&
          !usedIds.has(card.instanceId) &&
          normalizeCardNameText(card.nameOverride ?? card.card.name) === query
      );
      const fallback = exact ?? player.hell.find(
        card =>
          card.card.type === 'Avatar' &&
          !usedIds.has(card.instanceId) &&
          cardMatchesDelimitedName(card, query)
      );
      if (fallback) {
        usedIds.add(fallback.instanceId);
        picked.push(fallback);
      }
    }
    if (picked.length === 0) {
      return {
        ...state,
        eventLog: [
          ...state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceAvatar.card.name}: ไม่พบ Avatar "กุ่ย", "ฮอล" หรือ "นาย" ในนรก`,
            actorId: plan.actorId
          }
        ]
      };
    }
    const pickedIds = new Set(picked.map(c => c.instanceId));
    const attachedClean: CardInstance[] = picked.map(card => ({
      ...card,
      controllerId: effect.playerId,
      isFaceUp: true,
      isRested: false,
      layerModifiers: [],
      attachedInstances: []
    }));
    let next: GameState = {
      ...state,
      players: {
        ...state.players,
        [effect.playerId]: {
          ...player,
          hell: player.hell.filter(c => !pickedIds.has(c.instanceId)),
          avatarZone: player.avatarZone.map(av =>
            av.instanceId === sourceAvatar.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, ...attachedClean] }
              : av
          )
        }
      },
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${sourceAvatar.card.name}: นำ ${picked.map(c => `"${c.card.name}"`).join(', ')} จากนรกมาสวมใส่`,
          actorId: plan.actorId
        }
      ]
    };
    next = appendGameEvents(next, picked.map((card, idx) => ({
      type: 'CARD_MOVED' as const,
      instanceId: card.instanceId,
      ownerId: getOriginalOwnerId(card),
      controllerId: effect.playerId,
      from: 'hell',
      to: 'avatarZone',
      actorId: plan.actorId,
      eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + idx}:cc01-007-equip:${card.instanceId}`
    })));
    return recomputeContinuousEffects(next);
  },
  cc01_014_wutatu_equip: ({ state, plan, effect }) => {
    if (effect.kind !== 'cc01_014_wutatu_equip') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceAvatar = player.avatarZone.find(av => av.instanceId === effect.sourceInstanceId);
    if (!sourceAvatar) return null;
    const otherAllies = player.avatarZone.filter(av => av.instanceId !== sourceAvatar.instanceId);
    if (otherAllies.length === 0) return null;

    const attachToHost = (curr: GameState, hostId: string): GameState | null => {
      const owner = curr.players[effect.playerId];
      if (!owner) return null;
      const wutatu = owner.avatarZone.find(av => av.instanceId === sourceAvatar.instanceId);
      const host = owner.avatarZone.find(av => av.instanceId === hostId && av.instanceId !== sourceAvatar.instanceId);
      if (!wutatu || !host) return null;
      const players = { ...curr.players };
      const moveEvents: import('./gameEvents').GameEvent[] = [];
      for (const oldAtt of wutatu.attachedInstances) {
        const origOwnerId = getOriginalOwnerId(oldAtt);
        const origOwner = players[origOwnerId] ?? owner;
        players[origOwner.id] = {
          ...origOwner,
          hell: [
            ...origOwner.hell,
            { ...oldAtt, controllerId: origOwner.id, isFaceUp: true, isRested: false, layerModifiers: [], attachedInstances: [] }
          ]
        };
        moveEvents.push({
          type: 'CARD_MOVED',
          instanceId: oldAtt.instanceId,
          ownerId: origOwner.id,
          controllerId: origOwner.id,
          from: 'avatarZone',
          to: 'hell',
          actorId: plan.actorId,
          eventId: `${curr.id}:${(curr.gameEvents?.length ?? 0) + moveEvents.length}:cc01-014-old-att:${oldAtt.instanceId}`
        });
      }
      const cleanWutatu: CardInstance = {
        ...wutatu,
        controllerId: effect.playerId,
        isFaceUp: true,
        isRested: false,
        layerModifiers: [],
        attachedInstances: []
      };
      const updatedOwner = players[effect.playerId];
      players[effect.playerId] = {
        ...updatedOwner,
        avatarZone: updatedOwner.avatarZone
          .filter(av => av.instanceId !== wutatu.instanceId)
          .map(av =>
            av.instanceId === host.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, cleanWutatu] }
              : av
          )
      };
      moveEvents.push({
        type: 'CARD_MOVED',
        instanceId: wutatu.instanceId,
        ownerId: getOriginalOwnerId(wutatu),
        controllerId: effect.playerId,
        from: 'avatarZone',
        to: 'avatarZone',
        actorId: plan.actorId,
        eventId: `${curr.id}:${(curr.gameEvents?.length ?? 0) + moveEvents.length}:cc01-014-equip:${wutatu.instanceId}:${host.instanceId}`
      });
      const next = appendGameEvents({
        ...curr,
        players,
        eventLog: [
          ...curr.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${wutatu.card.name}: สวมใส่ให้ "${host.nameOverride ?? host.card.name}" (ได้รับ symbol ผี และ POWER +3)`,
            actorId: plan.actorId
          }
        ]
      }, moveEvents);
      return recomputeContinuousEffects(next);
    };

    if (effect.targetId) {
      if (!otherAllies.some(a => a.instanceId === effect.targetId)) return null;
      return attachToHost(state, effect.targetId);
    }
    if (otherAllies.length === 1) {
      return attachToHost(state, otherAllies[0].instanceId);
    }
    if (state.pendingModalChoice) return state;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = otherAllies.map((ally, idx) => {
      optionCardIds[idx + 1] = ally.instanceId;
      return {
        index: idx + 1,
        label: `สวมใส่ให้ "${ally.nameOverride ?? ally.card.name}" (POWER ${calculateNetPower(ally)})`,
        legal: true
      };
    });
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'CC01_014_EQUIP_TARGET',
        actorId: plan.actorId,
        playerId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: sourceAvatar.instanceId,
        sourceCardName: sourceAvatar.card.name,
        promptLabel: `${sourceAvatar.card.name}: เลือก Avatar ใบอื่นใน Avatar Zone ฝ่ายเราเพื่อสวมใส่`,
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  prmo_059_beam: ({ state, plan, effect }) => {
    if (effect.kind !== 'prmo_059_beam') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const source = sourceId ? findAnyCardInState(state, sourceId) : undefined;
    const sourceName = source?.card.name ?? 'บีมมมมมมมมมม';
    const sourceSymbol = resolvePlanSourceSymbol(state, plan);
    const otherHandCards = player.hand.filter(card => card.instanceId !== sourceId);
    const oppAvatars = state.playerOrder
      .filter(pid => pid !== effect.playerId)
      .flatMap(pid => state.players[pid]?.avatarZone ?? []);
    if (otherHandCards.length === 0 || oppAvatars.length === 0) return null;

    const hasResolvingMagic = Boolean(
      sourceId && player.magicZone.some(c => c.instanceId === sourceId)
    );

    if (effect.costInstanceId && effect.targetId) {
      const discardCard = otherHandCards.find(c => c.instanceId === effect.costInstanceId);
      const targetAv = oppAvatars.find(a => a.instanceId === effect.targetId);
      if (!discardCard || !targetAv) return null;
      const discarded = moveCardBetweenZones(state, {
        instanceId: discardCard.instanceId,
        actorId: plan.actorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(discardCard),
        effectMove: true,
        playerMandated: true,
        cause: 'PLAYER_ACTION',
        skipExitPrevention: true,
        skipReplacement: true
      });
      if (!discarded.ok) return null;
      let next = appendGameEvents(discarded.state, [{
        type: 'CARD_DISCARDED',
        instanceId: discardCard.instanceId,
        playerId: effect.playerId,
        actorId: plan.actorId,
        eventId: `${state.id}:${state.gameEvents?.length ?? 0}:prmo-059-discard:${discardCard.instanceId}`
      }]);
      const targeting = preventTargeting(next, plan.actorId, targetAv.instanceId, 'Magic', sourceSymbol);
      if (targeting.prevented) {
        next = targeting.state;
      } else if (!isCardImmuneToSourceSymbol(targetAv, sourceSymbol)) {
        const destroyed = moveCardBetweenZones(next, {
          instanceId: targetAv.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(targetAv),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: sourceName,
          preventionContext: {
            sourceCardType: 'Magic',
            ...(sourceSymbol ? { sourceCardSymbol: sourceSymbol } : {})
          }
        });
        if (!destroyed.ok) return null;
        next = destroyed.state;
      }
      if (hasResolvingMagic && sourceId) {
        next = cleanupResolvingMagicToHell(next, plan.actorId, sourceId);
      }
      return recomputeContinuousEffects({
        ...next,
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${sourceName}: ทิ้ง "${discardCard.card.name}" และทำลาย "${targetAv.nameOverride ?? targetAv.card.name}"`,
            actorId: plan.actorId
          }
        ]
      });
    }

    if (state.pendingModalChoice) return state;
    const expectedRevision = (state.stateRevision ?? 0) + 1;
    const optionCardIds: Record<number, string> = {};
    const options = otherHandCards.map((card, idx) => {
      optionCardIds[idx + 1] = card.instanceId;
      return {
        index: idx + 1,
        label: `ทิ้ง "${card.card.name}"`,
        legal: true
      };
    });
    const validTargetId = effect.targetId && oppAvatars.some(a => a.instanceId === effect.targetId)
      ? effect.targetId
      : undefined;
    return {
      ...state,
      stateRevision: expectedRevision,
      pendingModalChoice: {
        kind: 'PRMO_059_DISCARD_HAND',
        actorId: plan.actorId,
        playerId: effect.playerId,
        authorizedViewerId: effect.playerId,
        sourceCardInstanceId: sourceId,
        sourceCardName: sourceName,
        targetAvatarId: validTargetId,
        cleanupMagicToHell: hasResolvingMagic,
        promptLabel: `${sourceName}: เลือกทิ้งการ์ดบนมือ 1 ใบ เพื่อทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ`,
        options,
        optionCardIds,
        expectedRevision
      }
    };
  },
  sd02_016_very_fat_man: ({ state, plan, effect }) => {
    if (effect.kind !== 'sd02_016_very_fat_man') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const source = sourceId ? findAnyCardInState(state, sourceId) : undefined;
    const sourceName = source?.card.name ?? 'ระเบิดVery Fat Man';
    const sourceSymbol = resolvePlanSourceSymbol(state, plan);

    let next = state;
    const prepaidKey = sourceId
      ? (state.triggerUsage ?? []).find(
          key => key.startsWith('sd02-016-cost-paid:') && key.endsWith(`:${sourceId}`)
        )
      : undefined;

    if (prepaidKey) {
      next = {
        ...next,
        triggerUsage: (next.triggerUsage ?? []).filter(key => key !== prepaidKey)
      };
    } else {
      const pool: Array<{ card: CardInstance; fromHand: boolean }> = [
        ...player.hand
          .filter(c => c.card.type === 'Avatar' && c.instanceId !== sourceId)
          .map(card => ({ card, fromHand: true })),
        ...player.avatarZone
          .filter(c => c.card.type === 'Avatar')
          .map(card => ({ card, fromHand: false }))
      ];
      let chosenTriple: Array<{ card: CardInstance; fromHand: boolean }> | null = null;
      if (effect.costInstanceIds && effect.costInstanceIds.length === 3 && new Set(effect.costInstanceIds).size === 3) {
        const items = effect.costInstanceIds
          .map(id => pool.find(entry => entry.card.instanceId === id))
          .filter((entry): entry is { card: CardInstance; fromHand: boolean } => Boolean(entry));
        if (items.length === 3) {
          const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
          const valid = perms.some(([a, b, c]) =>
            cardMatchesDelimitedName(items[a].card, 'กุ่ย') &&
            cardMatchesDelimitedName(items[b].card, 'ฮอล') &&
            cardMatchesDelimitedName(items[c].card, 'นาย')
          );
          if (valid) chosenTriple = items;
        }
      }
      if (!chosenTriple) {
        const kuis = pool.filter(e => cardMatchesDelimitedName(e.card, 'กุ่ย'));
        const halls = pool.filter(e => cardMatchesDelimitedName(e.card, 'ฮอล'));
        const nais = pool.filter(e => cardMatchesDelimitedName(e.card, 'นาย'));
        outer: for (const k of kuis) {
          for (const h of halls) {
            if (h.card.instanceId === k.card.instanceId) continue;
            for (const n of nais) {
              if (n.card.instanceId === k.card.instanceId || n.card.instanceId === h.card.instanceId) continue;
              chosenTriple = [k, h, n];
              break outer;
            }
          }
        }
      }
      if (!chosenTriple) return null;
      for (const entry of chosenTriple) {
        const moved = moveCardBetweenZones(next, {
          instanceId: entry.card.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(entry.card),
          effectMove: true,
          playerMandated: true,
          cause: 'PLAYER_ACTION',
          skipExitPrevention: true,
          skipReplacement: true
        });
        if (!moved.ok) return null;
        next = moved.state;
        if (entry.fromHand) {
          next = appendGameEvents(next, [{
            type: 'CARD_DISCARDED',
            instanceId: entry.card.instanceId,
            playerId: effect.playerId,
            actorId: plan.actorId,
            eventId: `${state.id}:${next.gameEvents?.length ?? 0}:sd02-016-cost-discard:${entry.card.instanceId}`
          }]);
        }
      }
    }

    const destroyedAvatars: Array<{ instanceId: string; name: string; controllerId: string; cost: number; isOnlyOne?: boolean }> = [];
    for (const oppId of next.playerOrder) {
      if (oppId === effect.playerId) continue;
      const oppAvatars = [...(next.players[oppId]?.avatarZone ?? [])];
      for (const avatar of oppAvatars) {
        if (isCardImmuneToSourceSymbol(avatar, sourceSymbol)) continue;
        const moved = moveCardBetweenZones(next, {
          instanceId: avatar.instanceId,
          actorId: plan.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(avatar),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: sourceName,
          preventionContext: {
            sourceCardType: 'Magic',
            ...(sourceSymbol ? { sourceCardSymbol: sourceSymbol } : {})
          }
        });
        if (!moved.ok) return null;
        next = moved.state;
        if (!next.players[oppId]?.avatarZone.some(a => a.instanceId === avatar.instanceId)) {
          destroyedAvatars.push({
            instanceId: avatar.instanceId,
            name: avatar.nameOverride ?? avatar.card.name,
            controllerId: avatar.controllerId,
            cost: calculateEffectiveCost(avatar),
            isOnlyOne: avatar.card.isOnlyOne
          });
        }
      }
    }
    if (destroyedAvatars.length > 0 && postEffectDestructionReactionOpener && !next.reactionWindow && !next.pendingDestructionReplacement) {
      next = postEffectDestructionReactionOpener(next, destroyedAvatars, plan.actorId);
    }
    return recomputeContinuousEffects({
      ...next,
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${sourceName}: ทำลาย Avatar ฝ่ายตรงข้ามทุกใบ (${destroyedAvatars.length} ใบ)`,
          actorId: plan.actorId
        }
      ]
    });
  },
  bt09_012_handsome_kui_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_012_handsome_kui_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const sourceCard = sourceId ? (player.avatarZone.find(c => c.instanceId === sourceId) ?? findAnyCardInState(state, sourceId)) : undefined;
    if (sourceCard && sourceCard.summonedWithExactGem !== true) {
      return state;
    }
    const scoutCount = Math.min(7, player.deck.length);
    if (scoutCount === 0) return state;
    const topCards = player.deck.slice(0, scoutCount);
    const deckToHandLocked = isDeckToHandLockedByEffect(state, effect.playerId, resolvePlanSourceType(state, plan));
    const selectableInstanceIds = deckToHandLocked
      ? []
      : topCards
          .filter(card =>
            card.card.type === 'Avatar' &&
            cardMatchesName(card, 'วีรบุรุษ', false) &&
            (card.card.cost ?? 0) === 6
          )
          .map(card => card.instanceId);
    const scouted = scoutCards(state, effect.playerId, scoutCount, {
      viewerId: plan.actorId,
      destination: 'hand',
      minSelect: 0,
      maxSelect: selectableInstanceIds.length > 0 ? 1 : 0,
      selectableInstanceIds,
      unselectedDeckPosition: 'shuffle',
      scoutSourceName: sourceCard?.card.name ?? 'กุ่ย หน้าตาดี'
    });
    return scouted.ok ? scouted.state : state;
  },
  bt09_013_handsome_hall_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_013_handsome_hall_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const sourceCard = sourceId ? (player.avatarZone.find(c => c.instanceId === sourceId) ?? findAnyCardInState(state, sourceId)) : undefined;
    if (sourceCard && sourceCard.summonedWithExactGem !== true) {
      return state;
    }
    const eligible = player.hell.filter(card =>
      card.card.type === 'Avatar' &&
      cardMatchesName(card, 'วีรบุรุษ', false) &&
      (card.card.cost ?? 0) === 6
    );
    if (eligible.length === 0) return state;
    const begun = beginHellChoice(state, {
      effectKind: 'recover_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: plan.actorId,
      count: 1,
      minSelect: 1,
      maxSelect: 1,
      cardType: 'Avatar',
      names: [{ value: 'วีรบุรุษ', matching: 'DELIMITED_WORD_SEQUENCE' }],
      costAtLeast: 6,
      costAtMost: 6,
      destination: 'deck_shuffle'
    });
    if (!begun.ok) return state;
    return {
      ...begun.state,
      pendingChoiceContinuation: {
        kind: 'CC02_035_DRAW',
        actorId: plan.actorId,
        playerId: effect.playerId,
        count: 1
      }
    };
  },
  bt09_014_handsome_nai_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'bt09_014_handsome_nai_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const sourceId = effect.sourceInstanceId ?? plan.sourceInstanceId;
    const sourceCard = sourceId ? (player.avatarZone.find(c => c.instanceId === sourceId) ?? findAnyCardInState(state, sourceId)) : undefined;
    if (sourceCard && sourceCard.summonedWithExactGem !== true) {
      return state;
    }
    if (getRemainingAvatarSlots(player) < 1) return state;
    const begun = beginHellChoice(state, {
      effectKind: 'summon_from_hell',
      playerId: effect.playerId,
      actorId: plan.actorId,
      authorizedViewerId: plan.actorId,
      count: 1,
      minSelect: 1,
      maxSelect: 1,
      cardType: 'Avatar',
      names: [
        { value: 'กุ่ย', matching: 'DELIMITED_WORD_SEQUENCE' },
        { value: 'ฮอล', matching: 'DELIMITED_WORD_SEQUENCE' }
      ],
      destination: 'avatarZone',
      rested: false
    });
    return begun.ok ? begun.state : state;
  },
  ody1_026_ricky_friend_juti: ({ state, plan, effect }) => {
    if (effect.kind !== 'ody1_026_ricky_friend_juti') return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    const candidates = player.hell.filter(card =>
      card.card.type !== 'Life' &&
      (cardMatchesDelimitedName(card, 'กุ่ย') ||
        cardMatchesDelimitedName(card, 'ฮอล') ||
        cardMatchesDelimitedName(card, 'นาย'))
    );
    if (candidates.length > 0) {
      const maxCount = Math.min(3, candidates.length);
      const begun = beginHellChoice(state, {
        effectKind: 'recover_from_hell',
        playerId: effect.playerId,
        actorId: plan.actorId,
        authorizedViewerId: plan.actorId,
        count: maxCount,
        minSelect: 0,
        maxSelect: maxCount,
        cardType: 'ANY',
        names: [
          { value: 'กุ่ย', matching: 'DELIMITED_WORD_SEQUENCE' },
          { value: 'ฮอล', matching: 'DELIMITED_WORD_SEQUENCE' },
          { value: 'นาย', matching: 'DELIMITED_WORD_SEQUENCE' }
        ],
        destination: 'deck_shuffle'
      });
      if (!begun.ok) return state;
      return {
        ...begun.state,
        pendingChoiceContinuation: {
          kind: 'CC02_035_DRAW',
          actorId: plan.actorId,
          playerId: effect.playerId,
          count: 1
        }
      };
    }
    let next = state;
    const owner = next.players[effect.playerId];
    if (!owner) return next;
    const shuffledDeck = [...owner.deck];
    const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:ody1-026-shuffle`);
    for (let i = shuffledDeck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [shuffledDeck[i], shuffledDeck[j]] = [shuffledDeck[j], shuffledDeck[i]];
    }
    next = {
      ...next,
      players: {
        ...next.players,
        [effect.playerId]: { ...owner, deck: shuffledDeck }
      }
    };
    next = appendGameEvents(next, [{
      type: 'DECK_SHUFFLED',
      playerId: effect.playerId,
      cardCount: shuffledDeck.length,
      eventId: `${state.id}:${next.gameEvents?.length ?? 0}:ody1-026-shuffle:${effect.playerId}`
    }]);
    if (!isDeckToHandLockedByEffect(next, effect.playerId, resolvePlanSourceType(next, plan))) {
      const pAfterShuffle = next.players[effect.playerId];
      const drawTarget = pAfterShuffle?.deck.find(card => card.card.type !== 'Life');
      if (pAfterShuffle && drawTarget) {
        const moved = moveCardBetweenZones(next, {
          instanceId: drawTarget.instanceId,
          actorId: plan.actorId,
          destination: 'hand',
          destinationPlayerId: effect.playerId,
          effectMove: true
        });
        if (moved.ok) {
          const pDrawn = moved.state.players[effect.playerId];
          next = {
            ...moved.state,
            players: {
              ...moved.state.players,
              [effect.playerId]: {
                ...pDrawn,
                hand: pDrawn.hand.map(c => c.instanceId === drawTarget.instanceId ? { ...c, isFaceUp: true, isRested: false } : c)
              }
            }
          };
          next = appendGameEvents(next, [{
            type: 'CARD_DRAWN',
            playerId: effect.playerId,
            actorId: plan.actorId,
            instanceId: drawTarget.instanceId,
            eventId: `${state.id}:${next.gameEvents?.length ?? 0}:ody1-026-draw:${drawTarget.instanceId}`
          }]);
        }
      }
    }
    return recomputeContinuousEffects(next);
  }
};

function resolvePlanSourceType(state: GameState, plan: EffectPlan): Card['type'] | undefined {
  if (
    plan.sourceCardType === 'Avatar' ||
    plan.sourceCardType === 'Magic' ||
    plan.sourceCardType === 'Construct' ||
    plan.sourceCardType === 'Life'
  ) {
    return plan.sourceCardType;
  }
  return plan.sourceInstanceId ? findAnyCardInState(state, plan.sourceInstanceId)?.card.type : undefined;
}

function findAnyCardInState(state: GameState, instanceId: string): CardInstance | undefined {
  if (state.landMagicZone?.instanceId === instanceId) return state.landMagicZone;
  const findInAttachments = (attachments: CardInstance[]): CardInstance | undefined => {
    for (const item of attachments) {
      if (item.instanceId === instanceId) return item;
      const nested = findInAttachments(item.attachedInstances);
      if (nested) return nested;
    }
    return undefined;
  };
  for (const player of Object.values(state.players)) {
    for (const zone of [player.avatarZone, player.constructZone, player.magicZone, player.hand, player.hell, player.deck, player.lifeDeck, player.darkDimension]) {
      const found = zone.find(card => card.instanceId === instanceId);
      if (found) return found;
    }
    for (const avatar of player.avatarZone) {
      const attached = findInAttachments(avatar.attachedInstances);
      if (attached) return attached;
    }
  }
  return undefined;
}

function countDistinctHellSymbolAvatars(player: GameState['players'][string], symbol: string): number {
  const names = new Set<string>();
  for (const card of player.hell) {
    if (card.card.type === 'Avatar' && card.card.symbol?.includes(symbol)) {
      names.add(card.nameOverride ?? card.card.name);
    }
  }
  return names.size;
}

function executeMillWithHooks(
  state: GameState,
  options: { actorId: string; targetPlayerId: string; count: number; sourceCardName?: string; sourceCardType?: Card['type']; depth?: number; allMilledOut?: CardInstance[]; directMilledOut?: CardInstance[] }
): GameState | null {
  const targetPlayer = state.players[options.targetPlayerId];
  if (!targetPlayer || !Number.isSafeInteger(options.count) || options.count < 0) return null;
  const depth = options.depth ?? 0;
  if (depth > 12) return state;
  const allMilled = options.allMilledOut ?? [];
  // KD02-008 นายนิรยบาล อ้วน: +2 mill when an own card ability (other than "นายนิรยบาล อ้วน") mills.
  const actorPlayer = state.players[options.actorId];
  const isFatSource = options.sourceCardName === 'นายนิรยบาล อ้วน';
  const fatBonusCount = (!isFatSource && actorPlayer)
    ? actorPlayer.avatarZone.filter(avatar =>
        !isCardAbilitiesBlanked(avatar, state.turnNumber) &&
        /เมื่อมีการ\s*ธรณีสูบ\s*จากความสามารถของการ์ดฝ่ายเรา\s*ยกเว้น\s*["“]นายนิรยบาล อ้วน["”]\s*ธรณีสูบ\s*เพิ่ม\s*2\s*ใบ/.test(avatar.card.mainEffect ?? '')
      ).length * 2
    : 0;
  const effectiveCount = options.count > 0 ? options.count + fatBonusCount : 0;

  let next = state;
  const milledCards: CardInstance[] = [];
  for (const card of targetPlayer.deck.slice(0, effectiveCount)) {
    const moved = moveCardBetweenZones(next, {
      instanceId: card.instanceId,
      actorId: options.actorId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(card),
      effectMove: true,
      cause: 'EFFECT'
    });
    if (!moved.ok) return null;
    next = moved.state;
    milledCards.push(card);
    allMilled.push(card);
    if (options.directMilledOut && depth === 0) options.directMilledOut.push(card);
  }
  const milledIds = milledCards.map(c => c.instanceId);
  const emitted = [];
  if (milledIds.length) {
    emitted.push({
      type: 'DECK_MILLED' as const,
      playerId: options.targetPlayerId,
      cardInstanceIds: milledIds,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-mill:${milledIds.join(',')}`
    });
  }
  if (effectiveCount > 0 && next.players[options.targetPlayerId].deck.length === 0) {
    emitted.push({
      type: 'PLAYER_DECKED_OUT' as const,
      playerId: options.targetPlayerId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-deck-out:${options.targetPlayerId}`
    });
  }
  if (emitted.length) next = appendGameEvents(next, emitted);

  const milledByVirus = Boolean(options.sourceCardName?.includes('ไวรัส'));
  const milledByMigraineAvatar = Boolean(
    options.sourceCardType === 'Avatar' &&
    options.sourceCardName?.includes('ไมเกรน')
  );

  // 1) Process mandatory automatic triggers on milled cards (Virus exile, KD04-012 return to hand, BT06-030 summon, KD02-009 recursive mills).
  for (const milledCard of milledCards) {
    const ownerId = getOriginalOwnerId(milledCard);
    const mainEffect = milledCard.card.mainEffect ?? '';
    // KD04-012 ("สุดยอดท่าไม้ตายผู้กล้า THE END"): when milled by a "ไมเกรน" Avatar, return to owner's hand.
    if (
      milledByMigraineAvatar &&
      isKd04012TheEnd(milledCard) &&
      next.players[ownerId]?.hell.some(c => c.instanceId === milledCard.instanceId)
    ) {
      const returned = moveCardBetweenZones(next, {
        instanceId: milledCard.instanceId,
        actorId: ownerId,
        destination: 'hand',
        destinationPlayerId: ownerId,
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: milledCard.card.name
      });
      if (returned.ok) {
        next = {
          ...returned.state,
          eventLog: [
            ...returned.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${milledCard.card.name}: ถูก ธรณีสูบ ด้วย Avatar "ไมเกรน" — นำการ์ดใบนี้ขึ้นมือ`,
              actorId: ownerId
            }
          ]
        };
      }
      continue;
    }
    // BT11-020/021/022 Virus: when milled by a "ไวรัส" card, banish self to darkDimension.
    if (milledByVirus &&
      /เมื่อ\s*Avatar\s*ใบนี้ถูก\s*ธรณีสูบ\s*โดยการ์ด\s*["“]ไวรัส["”]\s*:\s*เนรเทศ\s*การ์ดใบนี้/.test(mainEffect) &&
      next.players[ownerId]?.hell.some(c => c.instanceId === milledCard.instanceId)) {
      const exiled = moveCardBetweenZones(next, {
        instanceId: milledCard.instanceId,
        actorId: ownerId,
        destination: 'darkDimension',
        destinationPlayerId: ownerId,
        effectMove: true,
        cause: 'EFFECT'
      });
      if (exiled.ok) next = exiled.state;
    }
    // BT06-030 อาม่อน No.7: when milled, automatically summon self to Avatar Zone if a slot is open.
    if (/เมื่อ\s*Avatar\s*ใบนี้ถูก\s*ธรณีสูบ\s*อัญเชิญ\s*Avatar\s*ใบนี้\s*ลงบน\s*Avatar Zone\s*ของฝ่ายเรา/.test(mainEffect)) {
      const owner = next.players[ownerId];
      if (owner && getRemainingAvatarSlots(owner) > 0 && owner.hell.some(c => c.instanceId === milledCard.instanceId)) {
        const summoned = moveCardBetweenZones(next, {
          instanceId: milledCard.instanceId,
          actorId: ownerId,
          destination: 'avatarZone',
          destinationPlayerId: ownerId,
          effectMove: true
        });
        if (summoned.ok) next = summoned.state;
      }
    }
    // KD02-009 นายนิรยบาล "เต๋า": when milled, both players mill 2.
    if (/เมื่อการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ\s*ธรณีสูบ\s*:\s*ทั้งสองฝ่าย\s*ธรณีสูบ\s*2\s*ใบ/.test(mainEffect)) {
      for (const pid of next.playerOrder) {
        const res = executeMillWithHooks(next, {
          actorId: ownerId,
          targetPlayerId: pid,
          count: 2,
          sourceCardName: milledCard.card.name,
          depth: depth + 1,
          allMilledOut: allMilled
        });
        if (res) next = res;
      }
    }
  }
  // 2) Open optional milled-to-Hell modal triggers (KD02-007 / CC01-029, KD02-014) only after all recursive mills complete.
  if (depth === 0) {
    for (const milledCard of allMilled) {
      const ownerId = getOriginalOwnerId(milledCard);
      const mainEffect = milledCard.card.mainEffect ?? '';
      // KD02-007 / CC01-029 นายนิรยบาล แว่น: when milled by ธรณีสูบ, may summon self from Hell.
      if (/ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ\s*ธรณีสูบ(?:\s*\(ส่งการ์ดใบบนสุดจาก Deck ตกนรก\))?\s*:\s*สามารถอัญเชิญการ์ดใบนี้ลง\s*Avatar Zone\s*จากนรกได้/.test(mainEffect) &&
        !next.pendingModalChoice && !next.pendingHellChoice && !next.pendingDeckChoice) {
        const owner = next.players[ownerId];
        if (owner && getRemainingAvatarSlots(owner) > 0 && owner.hell.some(c => c.instanceId === milledCard.instanceId)) {
          const modalRev = (next.stateRevision ?? 0) + 1;
          next = {
            ...next,
            stateRevision: modalRev,
            pendingModalChoice: {
              kind: 'KD02_007_MILLED',
              playerId: ownerId,
              actorId: ownerId,
              authorizedViewerId: ownerId,
              sourceCardInstanceId: milledCard.instanceId,
              sourceCardName: milledCard.card.name,
              promptLabel: `ถูกส่งลงนรกด้วย ธรณีสูบ: อัญเชิญ "${milledCard.card.name}" ลง Avatar Zone หรือไม่?`,
              options: [
                { index: 1, label: `อัญเชิญ "${milledCard.card.name}" ลง Avatar Zone`, legal: true },
                { index: 2, label: 'ไม่ใช้อัญเชิญ (คงไว้ในนรก)', legal: true }
              ],
              expectedRevision: modalRev
            }
          };
        }
      }
      // KD02-014 สัญญาเลือด: when milled by ธรณีสูบ, may banish self to summon 1 "นายนิรยบาล" from Hell.
      if (/ถ้าการ์ดใบนี้ถูก\s*ธรณีสูบ\s*:\s*สามารถ\s*เนรเทศ\s*การ์ดใบนี้\s*อัญเชิญ\s*["“]นายนิรยบาล["”]\s*1\s*ใบ\s*จากนรก/.test(mainEffect) &&
        !next.pendingModalChoice && !next.pendingHellChoice && !next.pendingDeckChoice) {
        const owner = next.players[ownerId];
        const hasTarget = owner && getRemainingAvatarSlots(owner) > 0 && owner.hell.some(c =>
          c.card.type === 'Avatar' &&
          cardMatchesName(c, 'นายนิรยบาล') &&
          validateAvatarSummonRules(next, ownerId, c, { fromZone: 'hell' }) === null
        );
        if (owner && hasTarget && owner.hell.some(c => c.instanceId === milledCard.instanceId)) {
          const modalRev = (next.stateRevision ?? 0) + 1;
          next = {
            ...next,
            stateRevision: modalRev,
            pendingModalChoice: {
              kind: 'KD02_014_MILLED',
              playerId: ownerId,
              actorId: ownerId,
              authorizedViewerId: ownerId,
              sourceCardInstanceId: milledCard.instanceId,
              sourceCardName: milledCard.card.name,
              promptLabel: `ถูก ธรณีสูบ: เนรเทศ "${milledCard.card.name}" เพื่ออัญเชิญ "นายนิรยบาล" จากนรกหรือไม่?`,
              options: [
                { index: 1, label: `เนรเทศ "${milledCard.card.name}" และอัญเชิญ "นายนิรยบาล" 1 ใบ`, legal: true },
                { index: 2, label: 'ไม่ใช้ความสามารถ (คงไว้ในนรก)', legal: true }
              ],
              expectedRevision: modalRev
            }
          };
        }
      }
    }
  }
  return next;
}

function validateEffectPreconditions(state: GameState, effect: EffectDefinition): string | null {
  if (!effect || !Object.hasOwn(defaultHandlers, effect.kind)) return 'unsupported effect';
  if ('count' in effect && (!Number.isInteger(effect.count) || effect.count < 0)) return 'invalid effect count';
  if ('amount' in effect && !Number.isFinite(effect.amount)) return 'invalid effect value';
  if (effect.kind === 'if_condition') {
    for (const sub of effect.thenEffects) {
      const err = validateEffectPreconditions(state, sub);
      if (err) return err;
    }
    for (const sub of effect.elseEffects ?? []) {
      const err = validateEffectPreconditions(state, sub);
      if (err) return err;
    }
    return null;
  }
  // Dynamic-target kinds resolve their target inside the handler (empty targetId
  // is the documented deterministic-AUTO selection, not a missing binding).
  const dynamicTarget = ('targetId' in effect) && !effect.targetId &&
    (effect.kind === 'bounce_avatar_from_magic_zone' || effect.kind === 'grant_keyword' ||
      effect.kind === 'blank_avatar_abilities' || effect.kind === 'bt06_014_last_words_send_servant');
  if (('targetId' in effect) && effect.kind !== 'cancel_chain_entry' && !dynamicTarget && effect.targetId !== '' &&
    !state.playerOrder.some(playerId => Object.values(state.players[playerId]).some(zone => Array.isArray(zone) && zone.some(card => card && typeof card === 'object' && 'instanceId' in card && card.instanceId === effect.targetId))) &&
    state.landMagicZone?.instanceId !== effect.targetId) {
    return 'invalid effect target';
  }
  return null;
}

function resolveEffectPlanInTransaction(
  state: GameState,
  plan: EffectPlan,
  handlers: Partial<Record<EffectDefinition['kind'], EffectHandler>> = {}
): EffectResolution {
  const plannedEffects = plan.sequence ? plan.sequence.flatMap(step => step.kind === 'effect' ? [step.effect] : []) : plan.effects;
  const plannedCosts = plan.sequence ? plan.sequence.flatMap(step => step.kind === 'cost' ? [step.cost] : []) : plan.costs ?? [];
  if (!state.players[plan.actorId] || (plannedEffects.length === 0 && plannedCosts.length === 0)) return fail(state, 'invalid actor or empty effect plan');
  const invariantError = validateGameState(state);
  if (invariantError) return fail(state, invariantError);
  for (const condition of plan.conditions ?? []) {
    if (!evaluateEffectCondition(state, condition)) return fail(state, 'effect condition failed');
  }
  for (const effect of plannedEffects) {
    const err = validateEffectPreconditions(state, effect);
    if (err) return fail(state, err);
  }
  for (const cost of plannedCosts) {
    if (cost.playerId !== plan.actorId) return fail(state, 'cost payer must be the acting player');
  }

  // Handlers are extensible and may mutate nested data. Isolate the entire transaction
  // so a later rejection or exception cannot leak partial changes into the caller's state.
  let staged = structuredClone(state);
  const applyEffect = (effect: EffectDefinition): boolean => {
    try {
      const handler = handlers[effect.kind] ?? defaultHandlers[effect.kind];
      const next = handler({ state: staged, plan, effect });
      if (!next || typeof next !== 'object' || !next.players) return false;
      staged = next;
      return true;
    } catch {
      return false;
    }
  };
  if (plan.sequence) {
    for (const step of plan.sequence) {
      if (staged.winnerId) break;
      if (step.kind === 'cost') {
        const paid = applyCost(staged, step.cost);
        if (!paid) return fail(state, 'cost cannot be paid');
        staged = paid;
      } else if (!applyEffect(step.effect)) {
        return fail(state, `effect handler rejected ${step.effect.kind}`);
      }
      if (staged.winnerId) break;
    }
  } else {
    for (const cost of plan.costs ?? []) {
      if (staged.winnerId) break;
      const paid = applyCost(staged, cost);
      if (!paid) return fail(state, 'cost cannot be paid');
      staged = paid;
    }
    for (const effect of plan.effects) {
      if (staged.winnerId) break;
      if (!applyEffect(effect)) return fail(state, `effect handler rejected ${effect.kind}`);
      if (staged.winnerId) break;
    }
  }
  return { ok: true, state: staged, logs: [] };
}

export function resolveEffectPlan(
  state: GameState,
  plan: EffectPlan,
  handlers: Partial<Record<EffectDefinition['kind'], EffectHandler>> = {}
): EffectResolution {
  let failure: EffectResolution | null = null;
  const plannedEffects = plan.sequence ? plan.sequence.flatMap(step => step.kind === 'effect' ? [step.effect] : []) : plan.effects;
  const pendingModalOrChoiceCheck = plannedEffects.some(effect =>
    (effect.kind === 'kd01_015_choice' && !effect.mode) ||
    (effect.kind === 'cc02_011_tutankhamun_juti' && !effect.mode && !effect.targetIds?.length) ||
    (effect.kind === 'cc03_019_mammoth_last_words' && effect.returnToBottom === undefined) ||
    (effect.kind === 'cc03_044_bkk_moon' && !effect.handSummonId) ||
    (effect.kind === 'return_to_deck' && Boolean(effect.opponentHandReveal) && effect.instanceIds.length === 0) ||
    (effect.kind === 'bt10_021_modal_search' && !effect.mode) ||
    effect.kind === 'bt07_058_bank_portal' ||
    (effect.kind === 'bt06_023_sac_mill_summon_bank' && !effect.preferredSummonId) ||
    (effect.kind === 'cc02_035_ecycle' && !effect.hellTargetId) ||
    (effect.kind === 'bt09_032_wendigo_wipe' && !effect.keepAvatarId) ||
    effect.kind === 'bt10_040_juti' ||
    (effect.kind === 'bt11_070_mango_land_recover' && !effect.hellTargetId) ||
    (effect.kind === 'bt12_046_juti' && !effect.hellTargetId) ||
    effect.kind === 'cc01_050_sd_plaza' ||
    effect.kind === 'prmo_140_juti' ||
    (effect.kind === 'prmo_153_juti' && !effect.targetAvatarId) ||
    (effect.kind === 'bt10_003_modal_search' && !effect.mode) ||
    effect.kind === 'bt10_013_unite_summon' ||
    (effect.kind === 'rm01_011_juti' && !effect.hellTargetId) ||
    (effect.kind === 'cc03_049_on_equip_destroy_magic' && !effect.targetId) ||
    (effect.kind === 'kd04_017_micro_plaza_search' && !effect.deckTargetId) ||
    (effect.kind === 'kd04_004_proto_migraine_evolve' && !effect.deckTargetId) ||
    (effect.kind === 'cc03_004_hand_summon_attach_mod' && !effect.hellTargetId) ||
    (effect.kind === 'cc03_004_battle_start_evolve' && !effect.hellTargetId) ||
    effect.kind === 'cc01_045_shop_rule' ||
    effect.kind === 'kd04_001_critical_migraine_modal' ||
    (effect.kind === 'kd04_012_grant_battle_all' && !effect.targetId) ||
    effect.kind === 'kd04_012_hell_exile_attach_mods' ||
    effect.kind === 'bt10_031_modal' ||
    effect.kind === 'bt07_027_bgn_juti' ||
    effect.kind === 'bt02_043_rps_destroy' ||
    effect.kind === 'cc03_001_shiva_juti' ||
    effect.kind === 'cc03_001_shiva_destroy_and_buff' ||
    effect.kind === 'cc03_003_indra_field_scout' ||
    effect.kind === 'cc03_003_indra_hell_end' ||
    effect.kind === 'bt09_001_shiva_wheelchair_summon' ||
    effect.kind === 'cc03_042_equivalent_exchange' ||
    effect.kind === 'bt07_001_flip_own_life_activate' ||
    (effect.kind === 'bt05_004_tristan_destroy_field' && !effect.targetId) ||
    effect.kind === 'bt05_014_lancelot_juti' ||
    effect.kind === 'rm01_006_arthur_juti' ||
    (effect.kind === 'search_to_hand' && effect.instanceIds.length === 0) ||
    effect.kind === 'bt01_020_shrine_juti' ||
    effect.kind === 'bt03_044_pee_shrine' ||
    (effect.kind === 'cc01_014_wutatu_equip' && !effect.targetId) ||
    (effect.kind === 'prmo_059_beam' && (!effect.costInstanceId || !effect.targetId)) ||
    effect.kind === 'bt09_012_handsome_kui_juti' ||
    effect.kind === 'bt09_013_handsome_hall_juti' ||
    effect.kind === 'bt09_014_handsome_nai_juti' ||
    effect.kind === 'ody1_026_ricky_friend_juti'
  );
  const events: import('./gameEvents').GameEvent[] = plannedEffects.flatMap((effect, index) => {
    const choicePending = (effect.kind === 'recover_from_hell' && effect.instanceIds.length === 0) ||
      (effect.kind === 'hospital_recover_from_hell' && effect.instanceIds.length === 0) ||
      (effect.kind === 'banish_from_hell' && effect.instanceIds.length === 0) ||
      (effect.kind === 'search_deck' && effect.instanceIds.length === 0) ||
      (effect.kind === 'search_to_hand' && effect.instanceIds.length === 0) ||
      (effect.kind === 'summon_from_hell' && !effect.instanceId) ||
      (effect.kind === 'kd01_015_choice' && !effect.mode) ||
      (effect.kind === 'cc02_011_tutankhamun_juti' && !effect.mode && !effect.targetIds?.length) ||
      (effect.kind === 'cc03_019_mammoth_last_words' && effect.returnToBottom === undefined) ||
      (effect.kind === 'cc03_044_bkk_moon' && !effect.handSummonId) ||
      (effect.kind === 'return_to_deck' && Boolean(effect.opponentHandReveal) && effect.instanceIds.length === 0) ||
      (effect.kind === 'guess_top_deck' && !effect.declaredGuess) ||
      (effect.kind === 'bt10_021_modal_search' && !effect.mode) ||
      effect.kind === 'bt07_058_bank_portal' ||
      (effect.kind === 'bt06_023_sac_mill_summon_bank' && !effect.preferredSummonId) ||
      (effect.kind === 'cc02_035_ecycle' && !effect.hellTargetId) ||
      (effect.kind === 'bt09_032_wendigo_wipe' && !effect.keepAvatarId) ||
      effect.kind === 'bt10_040_juti' ||
      (effect.kind === 'bt11_070_mango_land_recover' && !effect.hellTargetId) ||
      (effect.kind === 'bt12_046_juti' && !effect.hellTargetId) ||
      effect.kind === 'cc01_050_sd_plaza' ||
      effect.kind === 'prmo_140_juti' ||
      (effect.kind === 'prmo_153_juti' && !effect.targetAvatarId) ||
      (effect.kind === 'bt10_003_modal_search' && !effect.mode) ||
      effect.kind === 'bt10_013_unite_summon' ||
      (effect.kind === 'rm01_011_juti' && !effect.hellTargetId) ||
      (effect.kind === 'cc03_049_on_equip_destroy_magic' && !effect.targetId) ||
      (effect.kind === 'kd04_017_micro_plaza_search' && !effect.deckTargetId) ||
      (effect.kind === 'kd04_004_proto_migraine_evolve' && !effect.deckTargetId) ||
      (effect.kind === 'cc03_004_hand_summon_attach_mod' && !effect.hellTargetId) ||
      (effect.kind === 'cc03_004_battle_start_evolve' && !effect.hellTargetId) ||
      effect.kind === 'cc01_045_shop_rule' ||
      effect.kind === 'kd04_001_critical_migraine_modal' ||
      (effect.kind === 'kd04_012_grant_battle_all' && !effect.targetId) ||
      effect.kind === 'kd04_012_hell_exile_attach_mods' ||
      effect.kind === 'bt10_031_modal' ||
      effect.kind === 'bt07_027_bgn_juti' ||
      effect.kind === 'bt02_043_rps_destroy' ||
      effect.kind === 'cc03_001_shiva_juti' ||
      effect.kind === 'cc03_001_shiva_destroy_and_buff' ||
      effect.kind === 'cc03_003_indra_field_scout' ||
      effect.kind === 'cc03_003_indra_hell_end' ||
      effect.kind === 'bt09_001_shiva_wheelchair_summon' ||
      effect.kind === 'cc03_042_equivalent_exchange' ||
      effect.kind === 'bt07_001_flip_own_life_activate' ||
      (effect.kind === 'bt05_004_tristan_destroy_field' && !effect.targetId) ||
      effect.kind === 'bt05_014_lancelot_juti' ||
      effect.kind === 'rm01_006_arthur_juti' ||
      effect.kind === 'bt01_020_shrine_juti' ||
      effect.kind === 'bt03_044_pee_shrine' ||
      (effect.kind === 'cc01_014_wutatu_equip' && !effect.targetId) ||
      (effect.kind === 'prmo_059_beam' && (!effect.costInstanceId || !effect.targetId)) ||
      effect.kind === 'bt09_012_handsome_kui_juti' ||
      effect.kind === 'bt09_013_handsome_hall_juti' ||
      effect.kind === 'bt09_014_handsome_nai_juti' ||
      effect.kind === 'ody1_026_ricky_friend_juti';
    return choicePending ? [] : [{ type: 'EFFECT_RESOLVED' as const, actorId: plan.actorId,
      effectKind: effect.kind, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${plan.actorId}:${index}:${effect.kind}` }];
  });
  const transaction = runGameTransaction(state, draft => {
    const result = resolveEffectPlanInTransaction(draft, plan, handlers);
    if (!result.ok) {
      failure = result;
      return null;
    }
    if (
      pendingModalOrChoiceCheck &&
      !result.state.pendingModalChoice &&
      !result.state.pendingHellChoice &&
      !result.state.pendingDeckChoice
    ) {
      plannedEffects.forEach((effect, index) => {
        if ((effect.kind === 'kd01_015_choice' && !effect.mode) ||
          (effect.kind === 'cc02_011_tutankhamun_juti' && !effect.mode && !effect.targetIds?.length) ||
          (effect.kind === 'cc03_019_mammoth_last_words' && effect.returnToBottom === undefined) ||
          (effect.kind === 'cc03_044_bkk_moon' && !effect.handSummonId) ||
          (effect.kind === 'return_to_deck' && Boolean(effect.opponentHandReveal) && effect.instanceIds.length === 0) ||
          (effect.kind === 'bt10_021_modal_search' && !effect.mode) ||
          effect.kind === 'bt07_058_bank_portal' ||
          (effect.kind === 'bt06_023_sac_mill_summon_bank' && !effect.preferredSummonId) ||
          (effect.kind === 'cc02_035_ecycle' && !effect.hellTargetId) ||
          (effect.kind === 'bt09_032_wendigo_wipe' && !effect.keepAvatarId) ||
          effect.kind === 'bt10_040_juti' ||
          (effect.kind === 'bt11_070_mango_land_recover' && !effect.hellTargetId) ||
          (effect.kind === 'bt12_046_juti' && !effect.hellTargetId) ||
          effect.kind === 'cc01_050_sd_plaza' ||
          effect.kind === 'prmo_140_juti' ||
          (effect.kind === 'prmo_153_juti' && !effect.targetAvatarId) ||
          (effect.kind === 'bt10_003_modal_search' && !effect.mode) ||
          effect.kind === 'bt10_013_unite_summon' ||
          (effect.kind === 'rm01_011_juti' && !effect.hellTargetId) ||
          (effect.kind === 'cc03_049_on_equip_destroy_magic' && !effect.targetId) ||
          (effect.kind === 'kd04_017_micro_plaza_search' && !effect.deckTargetId) ||
          (effect.kind === 'kd04_004_proto_migraine_evolve' && !effect.deckTargetId) ||
          (effect.kind === 'cc03_004_hand_summon_attach_mod' && !effect.hellTargetId) ||
          (effect.kind === 'cc03_004_battle_start_evolve' && !effect.hellTargetId) ||
          effect.kind === 'cc01_045_shop_rule' ||
          effect.kind === 'kd04_001_critical_migraine_modal' ||
          (effect.kind === 'kd04_012_grant_battle_all' && !effect.targetId) ||
          effect.kind === 'kd04_012_hell_exile_attach_mods' ||
          effect.kind === 'bt10_031_modal' ||
          effect.kind === 'bt07_027_bgn_juti' ||
          effect.kind === 'bt02_043_rps_destroy' ||
          effect.kind === 'cc03_001_shiva_juti' ||
          effect.kind === 'cc03_001_shiva_destroy_and_buff' ||
          effect.kind === 'cc03_003_indra_field_scout' ||
          effect.kind === 'cc03_003_indra_hell_end' ||
          effect.kind === 'bt09_001_shiva_wheelchair_summon' ||
          effect.kind === 'cc03_042_equivalent_exchange' ||
          effect.kind === 'bt07_001_flip_own_life_activate' ||
          (effect.kind === 'bt05_004_tristan_destroy_field' && !effect.targetId) ||
          effect.kind === 'bt05_014_lancelot_juti' ||
          effect.kind === 'rm01_006_arthur_juti' ||
          (effect.kind === 'search_to_hand' && effect.instanceIds.length === 0) ||
          effect.kind === 'bt01_020_shrine_juti' ||
          effect.kind === 'bt03_044_pee_shrine' ||
          (effect.kind === 'cc01_014_wutatu_equip' && !effect.targetId) ||
          (effect.kind === 'prmo_059_beam' && (!effect.costInstanceId || !effect.targetId))) {
          events.push({
            type: 'EFFECT_RESOLVED' as const,
            actorId: plan.actorId,
            effectKind: effect.kind,
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${plan.actorId}:${index}:${effect.kind}`
          });
        }
      });
    }
    let finalizedState = result.state;
    const activePlayerId = finalizedState.playerOrder[finalizedState.currentTurnPlayerIndex];
    const sourceType = resolvePlanSourceType(state, plan);
    if (
      finalizedState.currentPhase === 'MAIN' &&
      plan.actorId === activePlayerId &&
      sourceType !== 'Life' &&
      finalizedState.players[plan.actorId] &&
      finalizedState.players[plan.actorId].mainPhaseActionTakenOnTurn !== finalizedState.turnNumber
    ) {
      finalizedState = {
        ...finalizedState,
        players: {
          ...finalizedState.players,
          [plan.actorId]: {
            ...finalizedState.players[plan.actorId],
            mainPhaseActionTakenOnTurn: finalizedState.turnNumber
          }
        }
      };
    }
    return finalizedState;
  }, events);
  if (transaction.ok === false) return fail(state, failure?.reason ?? transaction.reason);
  return { ok: true, state: abortCombatIfParticipantsMissing(transaction.state), logs: [] };
}

export function dismissPendingHandReveal(state: GameState, viewerId: string): GameState {
  if (!state.pendingHandReveal || state.pendingHandReveal.viewerId !== viewerId) return state;
  return { ...state, pendingHandReveal: undefined };
}

function substituteGuessPlaceholders(
  effect: EffectDefinition,
  scoutedTopId: string,
  sourceInstanceId: string,
  battleTargetId: string
): EffectDefinition {
  const replaceStr = (value: string): string =>
    value === '__SCOUTED_TOP_CARD__'
      ? scoutedTopId
      : value === '__SOURCE_CARD__'
        ? sourceInstanceId
        : value === '__BATTLE_TARGET__'
          ? battleTargetId
          : value;
  const clone = structuredClone(effect) as Record<string, unknown>;
  for (const key of Object.keys(clone)) {
    const val = clone[key];
    if (typeof val === 'string') {
      clone[key] = replaceStr(val);
    } else if (Array.isArray(val)) {
      clone[key] = val.map(item => (typeof item === 'string' ? replaceStr(item) : item));
    }
  }
  if (clone.kind === 'if_condition') {
    clone.thenEffects = (clone.thenEffects as EffectDefinition[]).map(sub =>
      substituteGuessPlaceholders(sub, scoutedTopId, sourceInstanceId, battleTargetId));
    if (Array.isArray(clone.elseEffects)) {
      clone.elseEffects = (clone.elseEffects as EffectDefinition[]).map(sub =>
        substituteGuessPlaceholders(sub, scoutedTopId, sourceInstanceId, battleTargetId));
    }
  }
  return clone as unknown as EffectDefinition;
}

function applyTopDeckGuessOutcome(
  state: GameState,
  context: {
    casterPlayerId: string;
    targetPlayerId: string;
    actorId: string;
    sourceInstanceId?: string;
    sourceCardName: string;
    onMatchEffects: EffectDefinition[];
    onMissEffects: EffectDefinition[];
  },
  declaredGuess: import('./types').TopDeckGuessType
): GameState | null {
  const targetPlayer = state.players[context.targetPlayerId];
  const caster = state.players[context.casterPlayerId];
  if (!targetPlayer || !caster) return null;
  if (targetPlayer.deck.length === 0) {
    return {
      ...state,
      eventLog: [
        ...state.eventLog,
        {
          timestamp: Date.now(),
          type: 'TOP_DECK_GUESS_FIZZLED',
          description: `${context.sourceCardName}: Deck ของ ${targetPlayer.name} ไม่มีเหลือ (0 ใบ) — ความสามารถไม่ทำงาน`,
          actorId: context.actorId
        }
      ]
    };
  }
  const topCard = targetPlayer.deck[0];
  const matched = topCard.card.type === declaredGuess;
  const baseSeq = state.gameEvents?.length ?? 0;
  let staged: GameState = appendGameEvents({
    ...state,
    eventLog: [
      ...state.eventLog,
      {
        timestamp: Date.now(),
        type: 'TOP_DECK_GUESSED',
        description: `${caster.name} ประกาศ "${declaredGuess}" — สอดแนมใบบนสุดพบ "${topCard.card.name}" (${topCard.card.type}) → ${matched ? 'ทายถูก!' : 'ทายผิด'}`,
        actorId: context.casterPlayerId
      }
    ]
  }, [
    {
      type: 'DECK_SCOUTED',
      deckOwnerId: context.targetPlayerId,
      viewerId: context.casterPlayerId,
      cardInstanceIds: [topCard.instanceId],
      eventId: `${state.id}:${baseSeq}:guess-scout:${topCard.instanceId}`
    },
    {
      type: 'TOP_DECK_GUESSED',
      casterPlayerId: context.casterPlayerId,
      targetPlayerId: context.targetPlayerId,
      declaredType: declaredGuess,
      matched,
      revealedInstanceId: topCard.instanceId,
      eventId: `${state.id}:${baseSeq + 1}:guess-result:${topCard.instanceId}:${declaredGuess}`
    }
  ]);

  const branchEffects = matched ? context.onMatchEffects : context.onMissEffects;
  const plan: EffectPlan = {
    actorId: context.actorId,
    effects: [],
    ...(context.sourceInstanceId ? { sourceInstanceId: context.sourceInstanceId } : {})
  };
  const battleTargetId = staged.battleContext?.targetInstanceId ?? '';
  for (const rawSub of branchEffects) {
    if (staged.winnerId) break;
    const sub = substituteGuessPlaceholders(rawSub, topCard.instanceId, context.sourceInstanceId ?? '', battleTargetId);
    const err = validateEffectPreconditions(staged, sub);
    if (err) continue;
    const handler = defaultHandlers[sub.kind];
    if (!handler) continue;
    const next = handler({ state: staged, plan, effect: sub });
    if (next && typeof next === 'object' && next.players) {
      staged = next;
    }
  }
  return staged;
}

/** Resolves a pending zero-leak top-deck guess on the authoritative state (Local, AI, or Online Host). */
export function resolveTopDeckGuess(
  state: GameState,
  playerId: string,
  declaredGuess: import('./types').TopDeckGuessType,
  expectedRevision: number,
  commandId?: string
): EffectResolution {
  const pending = state.pendingTopDeckGuess;
  if (!pending || pending.casterPlayerId !== playerId) {
    return fail(state, 'No authorized pending top-deck guess');
  }
  if (!Number.isSafeInteger(expectedRevision) || pending.expectedRevision !== expectedRevision || state.stateRevision !== expectedRevision) {
    return fail(state, 'Stale top-deck guess revision');
  }
  if (!pending.allowedGuesses.includes(declaredGuess)) {
    return fail(state, 'Invalid declared card type');
  }
  if (commandId && state.processedCommandIds?.includes(commandId)) {
    return fail(state, 'Duplicate top-deck guess command');
  }

  let failure: EffectResolution | null = null;
  const events: import('./gameEvents').GameEvent[] = [{
    type: 'EFFECT_RESOLVED',
    actorId: pending.actorId,
    effectKind: 'guess_top_deck',
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:guess_top_deck:${pending.id}:${declaredGuess}`
  }];
  const transaction = runGameTransaction(state, draft => {
    let working: GameState = {
      ...draft,
      pendingTopDeckGuess: undefined,
      stateRevision: expectedRevision + 1,
      ...(commandId ? { processedCommandIds: [...(draft.processedCommandIds ?? []), commandId].slice(-128) } : {})
    };
    const outcome = applyTopDeckGuessOutcome(working, pending, declaredGuess);
    if (!outcome) {
      failure = fail(state, 'Failed to apply top-deck guess outcome');
      return null;
    }
    working = outcome;
    if (pending.cleanupMagicToHell && pending.sourceInstanceId) {
      working = cleanupResolvingMagicToHell(working, pending.actorId, pending.sourceInstanceId);
    }
    return working;
  }, events, { allowPendingPlayerChoice: true });

  if (transaction.ok === false) return fail(state, failure?.reason ?? transaction.reason);
  const resolved = abortCombatIfParticipantsMissing(transaction.state);
  const topLog = resolved.eventLog[resolved.eventLog.length - 1]?.description;
  return { ok: true, state: resolved, logs: topLog ? [topLog] : [] };
}
