import { dispatchTriggersForEvent } from './triggerEngine';
import type { GameState } from './types';

type GameEventPayload =
  | { type: 'CARD_MOVED'; instanceId?: string; ownerId: string; controllerId: string; from: string; to: string; actorId: string }
  | { type: 'CONTROL_CHANGED'; instanceId: string; ownerId: string; originalOwnerId: string; previousControllerId: string; controllerId: string; actorId: string }
  | { type: 'CONSTRUCT_ENTERED'; instanceId: string; name: string; playerId: string }
  | { type: 'CONSTRUCT_LEFT'; instanceId: string; name: string; playerId: string; destroyed?: boolean }
  | { type: 'MAGIC_PLAYED'; instanceId: string; subtype: import('./types').MagicSubtype; playerId: string; cardName?: string }
  | { type: 'MAGIC_RESOLVED'; instanceId: string; playerId: string }
  | { type: 'AVATAR_SUMMONED'; instanceId: string; playerId: string; exactGemPaid?: boolean; paidCost?: boolean }
  | { type: 'TOKEN_CREATED' | 'TOKEN_DESTROYED'; instanceId: string; playerId: string }
  | { type: 'ATTACK_DECLARED'; attackerId: string; targetId: string; playerId: string }
  | { type: 'UNITE_APPLIED'; playerId: string; attackerInstanceId: string; supporterInstanceId: string; supporterCardName: string }
  | { type: 'ATTACK_TARGET_CONFIRMED'; attackerId: string; targetType: 'AVATAR' | 'CONSTRUCT' | 'LIFE'; targetId: string; targetPlayerId: string; playerId: string }
  | {
      type: 'BATTLE_ENDED';
      attackerId: string;
      targetId: string;
      playerId: string;
      targetType?: 'AVATAR' | 'CONSTRUCT' | 'LIFE';
      targetPlayerId?: string;
      attackPower?: number;
      attackerName?: string;
      targetName?: string;
      redirectedByShield?: boolean;
      destroyedDefender?: boolean;
      destroyedAttacker?: boolean;
    }
  | { type: 'LIFE_REVEALED'; instanceId: string; playerId: string; actorId: string }
  | { type: 'CARD_DRAWN'; instanceId?: string; playerId: string; actorId: string }
  | { type: 'CARD_DISCARDED'; instanceId: string; playerId: string; actorId: string }
  | { type: 'DAMAGE_DEALT' | 'DAMAGE_TAKEN'; amount: number; sourceId?: string; targetPlayerId: string; actorId: string }
  | { type: 'AVATAR_DESTROYED'; instanceId: string; ownerId: string; controllerId: string; actorId: string; wasAbilitiesBlanked?: boolean; sourceCardName?: string }
  | { type: 'CARD_LEFT_FIELD'; instanceId: string; ownerId: string; controllerId: string; actorId: string }
  | { type: 'PHASE_STARTED' | 'PHASE_ENDED'; phase: import('./types').Phase; playerId: string; turnNumber: number }
  | { type: 'TURN_STARTED' | 'TURN_ENDED'; playerId: string; turnNumber: number }
  | { type: 'DECK_SHUFFLED'; playerId: string; cardCount: number }
  | { type: 'DECK_MILLED'; playerId: string; cardInstanceIds: string[] }
  | { type: 'DECK_SCOUTED'; deckOwnerId: string; viewerId: string; cardInstanceIds: string[] }
  | { type: 'DECK_SEARCHED'; deckOwnerId: string; actorId: string; destination: 'hand' | 'hell' | 'deck' | 'avatarZone' | 'landMagicZone' | 'magicZone'; instanceId?: string; found?: boolean }
  | { type: 'DECK_SEARCH_VERIFIED'; deckOwnerId: string; searcherId: string; verifierId: string }
  | { type: 'PLAYER_DECKED_OUT'; playerId: string }
  | { type: 'DUO_ENTERED'; instanceId: string; partnerId: string; playerId: string }
  | { type: 'ALTERNATIVE_WIN'; winnerId: string; reason: string; actorId: string }
  | { type: 'TOP_DECK_GUESSED'; casterPlayerId: string; targetPlayerId: string; declaredType: import('./types').TopDeckGuessType; matched: boolean; revealedInstanceId?: string }
  | { type: 'ATTACK_CANCELLED'; attackerId: string; targetId?: string; targetType?: 'AVATAR' | 'CONSTRUCT' | 'LIFE' | 'PENDING'; playerId: string; actorId: string }
  | { type: 'HAND_REVEALED'; viewerId: string; targetPlayerId: string; count: number }
  | { type: 'EFFECT_RESOLVED' | 'EFFECT_PREVENTED' | 'EFFECT_CANCELLED'; actorId: string; effectKind: 'schedule_avatar_destruction' | 'schedule_delayed_removal' | 'cancel_attack' | 'cancel_chain_ability' | 'reveal_opponent_hand' | 'draw' | 'modify_power' | 'set_power' | 'change_symbol' | 'change_name' | 'flip_life' | 'search_to_hand' | 'search_deck' | 'reset_power' | 'destroy_avatar' | 'bounce_avatar' | 'destroy_opponent_avatars' | 'recover_from_hell' | 'summon_from_hell' | 'banish_from_hell' | 'return_to_hand' | 'send_to_dark_dimension' | 'create_token' | 'if_condition' | 'change_avatar_control' | 'change_avatar_control_temporary' | 'cancel_chain_entry' | 'banish_avatar' | 'destroy_construct' | 'bounce_construct' | 'banish_construct' | 'return_to_deck' | 'sacrifice_avatar' | 'scout_cards' | 'mill' | 'cancel_pending_magic' | 'grant_keyword' | 'relocate_avatar_to_magic_zone' | 'schedule_delayed_summon' | 'swap_cost_and_power' | 'destroy_magic_or_land_card' | 'bounce_avatar_from_magic_zone' | 'suppress_ready_after_attack' | 'search_deck_or_hell_to_hand' | 'reset_both_hands_and_draw' | 'blank_avatar_abilities' | 'hospital_recover_from_hell' | 'survival_book_summon' | 'apply_alien_restriction_emblem' | 'bt09_020_hand_summon' | 'gal_capture_opponent_avatar' | 'summon_servant_from_magic_zone' | 'bt06_014_last_words_send_servant' | 'kd01_015_choice' | 'kd04_020_battle_mod_recover' | 'bt09_061_watch_battle_win' | 'prevent_avatar_destruction' | 'equip_from_hell_to_self' | 'modify_power_if_battling_color' | 'bt09_026_black_cat_ability' | 'bt11_003_negate_opponent_ability' | 'modify_power_per_named_avatar' | 'equip_self_from_hell' | 'change_battle_opponent_color' | 'bt11_024_penguin_hut_end_turn' | 'bt11_057_shining_world' | 'bt11_064_evolve_sir_nat' | 'cc02_011_tutankhamun_juti' | 'sd06_014_go_monty' | 'bt02_012_jack_juti' | 'bt07_028_wake_self' | 'kd02_001_hand_summon' | 'kd02_001_board_wipe' | 'kd02_002_lilith_recover' | 'kd02_005_doctor_juti' | 'kd02_006_attack_mill' | 'kd02_007_milled_summon' | 'kd02_009_milled_both_mill' | 'kd02_014_blood_pact' | 'kd02_020_hell_gate' | 'virus_summon_from_dark_dimension' | 'bt11_020_blaster_last_words' | 'bt11_021_trojan_summon' | 'bt11_022_creeper_attack' | 'bt11_059_install_drive' | 'bt11_060_hijack_react' | 'bt11_069_malware_zone' | 'bt09_030_lapine_hell_activate' | 'bt09_031_lucene_copy_magic' | 'bt06_049_generals_secret_plan' | 'bt08_039_rotc_king_scout' | 'cc01_019_silent_lieutenant_lock' | 'bt05_074_free_summon_cost4' | 'set_avatar_rest' | 'discard_cards' | 'summon_from_hand' | 'grant_destruction_shield' | 'grant_control_change_immunity' | 'declare_alternative_win' | 'guess_top_deck' | 'send_to_hell' | 'summon_from_deck' | 'bt05_059_black_code' | 'super_air_plane_summon' | 'cc03_019_mammoth_juti' | 'cc03_019_mammoth_last_words' | 'cc03_020_tony_juti' | 'cc03_044_bkk_moon' | 'equip_modification' | 'bt01_042_ricky_counterfeiter' | 'bt10_038_attack_banish_top2' | 'bt06_022_hell_summon' | 'cc02_002_hell_summon' | 'prmo_114_hand_summon' | 'bt06_023_sac_mill_summon_bank' | 'bt10_021_modal_search' | 'bt07_058_bank_portal' | 'bt12_056_discard_all_draw' | 'sl02_003_attack_discard' | 'cc02_035_ecycle' | 'bt12_017_juti' | 'bt12_016_hitter_summon' | 'bt12_065_himlein_redirect' | 'bt09_032_wendigo_hand_summon' | 'bt09_032_wendigo_wipe' | 'rm01_021_manao_hand_summon' | 'mango_last_words_to_magic_zone' | 'bt10_040_juti' | 'bt10_041_end_phase' | 'bt10_063_mango_roots' | 'bt11_070_mango_land_recover' | 'bt12_046_juti' | 'bt12_047_attack_wake' | 'cc01_050_sd_plaza' | 'cc03_021_hand_summon' | 'prmo_140_magic_zone_summon' | 'prmo_140_juti' | 'prmo_140_summon_from_magic_zone' | 'prmo_153_juti' | 'bt02_006_rich_man_negate' | 'bt03_057_expensive_kingdom_search' | 'bt10_003_modal_search' | 'bt10_003_unite_buff' | 'bt10_013_juti' | 'bt10_013_unite_summon' | 'bt10_032_hell_summon' | 'bt10_047_unite_wake' | 'rm01_011_juti' | 'rm01_011_mod_scout_mill' | 'cc03_049_on_equip_destroy_magic' | 'cc03_049_attack_discard2_wake' | 'kd04_017_micro_plaza_search' | 'kd04_004_proto_migraine_evolve' | 'cc03_004_hand_summon_attach_mod' | 'cc03_004_battle_start_evolve' | 'cc01_045_shop_rule' | 'kd04_001_critical_migraine_modal' | 'kd04_012_grant_battle_all' | 'kd04_012_hell_exile_attach_mods' | 'bt10_031_modal' | 'bt07_027_bgn_juti' | 'bt12_042_juti_equip' | 'bt07_061_end_show_bounce' | 'cc01_046_zero_base_power' | 'bt02_043_rps_destroy' | 'bt11_068_transfer' | 'cc03_001_shiva_juti' | 'cc03_001_shiva_destroy_and_buff' | 'cc03_003_indra_field_scout' | 'cc03_003_indra_hell_end' | 'bt10_001_ganesha_negate' | 'bt09_001_shiva_wheelchair_summon' | 'cc03_042_equivalent_exchange' | 'bt06_004_naga_match_power' | 'bt07_001_flip_own_life_activate' | 'bt05_004_tristan_destroy_field' | 'bt05_014_lancelot_juti' | 'rm01_006_arthur_juti' | 'bt10_057_one_two_two' | 'bt01_020_shrine_juti' | 'bt03_044_pee_shrine' | 'cc01_007_end_street_juti' | 'cc01_014_wutatu_equip' | 'cc01_014_transfer' | 'prmo_059_beam' | 'sd02_016_very_fat_man' | 'bt09_012_handsome_kui_juti' | 'bt09_013_handsome_hall_juti' | 'bt09_014_handsome_nai_juti' | 'ody1_026_ricky_friend_juti' }
  | { type: 'ACTION_CANCELLED'; actorId: string; targetInstanceId: string; targetKind: 'MAGIC_PLAY' | 'ABILITY' | 'CHAIN_ENTRY'; eventId: string }
  | { type: 'PREVENTION_APPLIED'; shieldId: string; kind: 'DAMAGE' | 'DESTRUCTION' | 'TARGETING'; actorId: string; targetId: string; targetPlayerId: string; preventedAmount: number; eventId: string };

export type GameEvent = GameEventPayload & { eventId: string };

export interface PendingGameEvent { sequence: number; event: GameEvent }

export type GameEventHandler = (event: GameEvent) => void;

const registeredGameEventHandlers = new Set<GameEventHandler>();
const activeDispatchKeys = new Set<string>();
let dispatchDepth = 0;
const MAX_EVENT_DISPATCH_DEPTH = 32;

/** Registers a side-effect listener (e.g., audio/VFX) invoked whenever new GameEvents are appended. */
export function subscribeGameEvents(handler: GameEventHandler): () => void {
  registeredGameEventHandlers.add(handler);
  return () => {
    registeredGameEventHandlers.delete(handler);
  };
}

/** Deterministic append-only event collection. Explicit event IDs make retries idempotent. */
export function appendGameEvents<T extends { gameEvents?: PendingGameEvent[] }>(target: T, events: GameEvent[]): T {
  const existing = target.gameEvents ?? [];
  const seenIds = new Set(existing.map(({ event }) => event.eventId));
  const appended: PendingGameEvent[] = [];
  for (const event of events) {
    if (!event.eventId) throw new TypeError('Game events require a stable eventId');
    if (seenIds.has(event.eventId)) continue;
    seenIds.add(event.eventId);
    appended.push({ sequence: existing.length + appended.length, event });
  }
  if (!appended.length) return target;
  const appendedEvents = appended.map(item => item.event);
  if (registeredGameEventHandlers.size > 0) {
    dispatchGameEvents(appendedEvents, [...registeredGameEventHandlers]);
  }
  const next = { ...target, gameEvents: [...existing, ...appended] };
  if ('players' in next && 'playerOrder' in next && 'currentTurnPlayerIndex' in next) {
    let dispatched = next as unknown as GameState;
    for (const item of appended) dispatched = dispatchTriggersForEvent(dispatched, item.event);
    return dispatched as unknown as T;
  }
  return next;
}

/** Dispatches an immutable snapshot and stops reentrant cycles for the same identified event. */
export function dispatchGameEvents(events: readonly GameEvent[], handlers: readonly GameEventHandler[]): void {
  if (dispatchDepth >= MAX_EVENT_DISPATCH_DEPTH) return;
  dispatchDepth += 1;
  try {
    for (const event of [...events]) {
      const key = event.eventId ?? JSON.stringify(event);
      if (activeDispatchKeys.has(key)) continue;
      activeDispatchKeys.add(key);
      try {
        for (const handler of handlers) handler(event);
      } finally {
        activeDispatchKeys.delete(key);
      }
    }
  } finally {
    dispatchDepth -= 1;
  }
}
