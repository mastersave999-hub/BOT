import { z } from 'zod';

/**
 * Phase 9.1 — Strict AST schema for the AI Card Effect Compiler.
 *
 * The schema is deliberately aligned with the EXISTING engine types:
 * - effect kinds mirror `CardTextEffect` from `cardTextAdapter.ts`
 * - continuous effects mirror `ContinuousPowerEffect` from `types.ts`
 * - timing/cost/condition/selector mirror the parsed card-text shapes
 *
 * The AI may only emit these typed structures. There is no field that could
 * carry code, GameState mutations, or target instanceIds — unknown keys are
 * rejected at the clause level and stripped inside effect variants, so a
 * prompt-injection payload can never smuggle executable data through.
 */

export const AI_EFFECT_AST_SCHEMA_VERSION = '1';

/** Rule Book 3.2 is the single source of truth for the interpreter. */
export const RULEBOOK_VERSION = '3.2';

/** Timing events the trigger engine actually dispatches (see cardTextAdapter EVENT_HEADERS). */
export const AI_TIMING_EVENTS = [
  'AVATAR_SUMMONED',
  'AVATAR_DESTROYED',
  'AVATAR_WOULD_BE_DESTROYED',
  'AVATAR_DESTROYED_IN_BATTLE',
  'ATTACK_DECLARED',
  'AVATAR_TARGETED',
  'BATTLE_STARTED',
  'BATTLE_ENDED',
  'MAGIC_PLAYED',
  'LIFE_REVEALED',
  'PHASE_STARTED',
  'BEFORE_MAIN_PHASE',
  'TURN_ENDED',
  'EXACT_COST',
  'DECK_MILLED',
  'ON_KILL_AVATAR',
  'CONSTRUCT_DESTROYED',
  'CONSTRUCT_WOULD_BE_DESTROYED',
  'ABILITY_USED',
  'DUO_ENTERED'
] as const;

export const AI_EFFECT_KINDS = [
  'draw_self',
  'draw_cards',
  'modify_power',
  'schedule_avatar_destruction',
  'set_power',
  'change_symbol',
  'change_name',
  'change_control',
  'flip_life',
  'search_deck_to_hand',
  'search_deck_or_hell_to_hand',
  'recover_from_hell',
  'summon_from_hell',
  'summon_from_hand',
  'summon_from_deck',
  'banish_from_hell',
  'search_deck',
  'return_to_hand',
  'send_to_dark_dimension',
  'create_token',
  'if_condition',
  'destroy_avatar',
  'bounce_avatar',
  'banish_avatar',
  'destroy_construct',
  'bounce_construct',
  'banish_construct',
  'return_to_deck',
  'sacrifice_avatar',
  'scout_cards',
  'mill_self',
  'mill_cards',
  'discard_cards',
  'set_avatar_rest',
  'blank_avatar_abilities',
  'cancel_pending_magic',
  'schedule_delayed_removal',
  'cancel_attack',
  'cancel_chain_ability',
  'reveal_opponent_hand',
  'grant_keyword',
  'relocate_to_magic_zone',
  'schedule_delayed_self_summon',
  'swap_cost_power',
  'destroy_magic_or_land_card',
  'bounce_from_magic_zone',
  'suppress_ready_after_attack',
  'grant_destruction_shield',
  'grant_control_change_immunity',
  'roll_dice',
  'declare_alternative_win',
  'guess_top_deck',
  'modal_choice'
] as const;

const nameReferenceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('quoted-word'),
    value: z.string().min(1).max(120),
    matching: z.literal('DELIMITED_WORD_SEQUENCE')
  }),
  z.object({
    kind: z.literal('exact-name'),
    value: z.string().min(1).max(120),
    matching: z.literal('EXACT_CARD_NAME')
  })
]);

const selectorSchema = z.object({
  controller: z.enum(['self', 'opponent', 'either']),
  cardTypes: z.array(z.string().min(1).max(40)).max(6),
  zones: z.array(z.enum(['บนสนาม', 'ในนรก', 'ในมิติดำ', 'จาก Deck', 'บนมือ', 'LIFE', 'Magic Zone', 'Avatar Zone', 'Construct Zone', 'Land Magic Zone'])).max(5),
  name: nameReferenceSchema.optional(),
  alternateNames: z.array(nameReferenceSchema).max(6).optional(),
  symbol: z.string().min(1).max(60).optional(),
  color: z.string().min(1).max(40).optional(),
  cost: z.object({
    comparison: z.enum(['at_most', 'at_least']),
    value: z.number().int().min(0).max(99)
  }).optional(),
  power: z.object({
    comparison: z.enum(['at_most', 'at_least']),
    value: z.number().int().min(0).max(999)
  }).optional(),
  rested: z.boolean().optional(),
  keywords: z.array(z.string().min(1).max(40)).max(6).optional()
});

const conditionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('avatar_name'), controller: z.enum(['self', 'opponent']), name: nameReferenceSchema }),
  z.object({ kind: z.literal('avatar_symbol'), controller: z.enum(['self', 'opponent']), symbol: z.string().min(1).max(60) }),
  z.object({ kind: z.literal('avatar_color'), controller: z.enum(['self', 'opponent']), color: z.string().min(1).max(40) }),
  z.object({
    kind: z.literal('hell_count'),
    controller: z.enum(['self', 'opponent']),
    minimum: z.number().int().min(0).max(99),
    cardType: z.enum(['Avatar', 'Construct', 'Magic']).optional(),
    nameIncludes: z.string().min(1).max(120).optional(),
    matching: z.enum(['DELIMITED_WORD_SEQUENCE', 'EXACT_CARD_NAME']).optional(),
    uniqueNames: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('zone_count'),
    controller: z.enum(['self', 'opponent']),
    zone: z.enum(['avatarZone', 'constructZone', 'magicZone', 'hand', 'lifeDeck', 'hell']),
    comparison: z.enum(['at_least', 'at_most', 'equals']),
    value: z.number().int().min(0).max(99)
  }),
  z.object({ kind: z.literal('construct_name'), controller: z.enum(['self', 'opponent']), name: nameReferenceSchema }),
  z.object({ kind: z.literal('critical'), controller: z.enum(['self', 'opponent']) }),
  z.object({
    kind: z.literal('face_up_life'),
    controller: z.enum(['self', 'opponent']),
    comparison: z.enum(['at_least', 'at_most', 'equals']),
    value: z.number().int().min(0).max(40),
    moreThanOpponent: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('power_threshold'),
    controller: z.enum(['self', 'opponent']),
    target: z.enum(['self', 'any_own_avatar']).default('self'),
    comparison: z.enum(['at_least', 'at_most']),
    value: z.number().int().min(0).max(99)
  }),
  z.object({
    kind: z.literal('cost_comparison'),
    controller: z.enum(['self', 'opponent']),
    comparison: z.enum(['less_than_self', 'greater_than_self', 'at_most']),
    value: z.number().int().min(0).max(99).optional()
  })
]);

const costSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('discard_from_hand'), count: z.number().int().min(1).max(10), selector: selectorSchema.optional() }),
  z.object({ kind: z.literal('sacrifice_avatar'), count: z.number().int().min(1).max(10), selector: selectorSchema.optional() }),
  z.object({ kind: z.literal('pay_gem'), amount: z.number().int().min(1).max(20), selector: selectorSchema.optional() }),
  z.object({ kind: z.literal('mill'), count: z.number().int().min(1).max(20) }),
  z.object({ kind: z.literal('banish'), count: z.number().int().min(1).max(10), selector: selectorSchema.optional() }),
  z.object({ kind: z.literal('flip_life'), face: z.enum(['up', 'down']), count: z.number().int().min(1).max(20) }),
  z.object({ kind: z.literal('destroy_avatar_in_magic_zone'), count: z.number().int().min(1).max(10), selector: selectorSchema.optional() })
]);

const timingSchema = z.object({
  frequency: z.literal('ONCE_PER_TURN').optional(),
  mode: z.enum(['CONTINUOUS', 'ACTIVATED', 'AUTOMATIC']).optional(),
  event: z.enum(AI_TIMING_EVENTS).optional(),
  actorRelation: z.enum(['SELF', 'OPPONENT']).optional(),
  eventSubject: z.literal('SOURCE').optional(),
  phase: z.enum(['DRAW', 'MAIN', 'BATTLE', 'END']).optional(),
  requiresExactGemPaid: z.boolean().optional()
});

const durationSchema = z.enum(['END_OF_BATTLE', 'END_OF_TURN', 'NEXT_DRAW_PHASE', 'PERMANENT']);

const leafEffectVariants = [
  z.object({ kind: z.literal('draw_self'), count: z.number().int().min(0).max(20), fillHandTo: z.number().int().min(1).max(20).optional() }),
  z.object({ kind: z.literal('draw_cards'), player: z.enum(['self', 'opponent']), count: z.number().int().min(0).max(20), fillHandTo: z.number().int().min(1).max(20).optional() }),
  z.object({
    kind: z.literal('modify_power'),
    amount: z.number().int().min(-999).max(999),
    target: z.enum(['selected_avatar', 'source_avatar', 'summoned_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']),
    duration: durationSchema,
    scalePerHellCards: z.object({
      controller: z.enum(['self', 'opponent']),
      everyN: z.number().int().min(1).max(20).default(1),
      cardType: z.enum(['Avatar', 'Construct', 'Magic']).optional(),
      nameIncludes: z.string().min(1).max(120).optional(),
      uniqueNames: z.boolean().optional()
    }).optional()
  }),
  z.object({ kind: z.literal('schedule_avatar_destruction'), target: z.enum(['selected_avatar', 'source_avatar']), phase: z.literal('END') }),
  z.object({ kind: z.literal('set_power'), value: z.number().int().min(0).max(999), target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']), duration: durationSchema }),
  z.object({ kind: z.literal('change_symbol'), symbol: z.string().max(60).default(''), nullify: z.boolean().optional(), target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']), duration: durationSchema }),
  z.object({ kind: z.literal('change_name'), newName: z.string().min(1).max(120), target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']), duration: durationSchema }),
  z.object({ kind: z.literal('change_control'), target: z.literal('selected_avatar'), duration: durationSchema }),
  z.object({
    kind: z.literal('flip_life'),
    face: z.enum(['up', 'down']),
    count: z.number().int().min(1).max(40),
    player: z.enum(['self', 'opponent']),
    allowWhileCritical: z.boolean().default(false),
    random: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('search_deck_to_hand'),
    cardType: z.string().min(1).max(40),
    name: nameReferenceSchema,
    count: z.number().int().min(1).max(10),
    shuffle: z.boolean()
  }),
  z.object({
    kind: z.literal('search_deck'),
    cardType: z.enum(['Avatar', 'Construct', 'Magic']).optional(),
    magicSubtype: z.enum(['Normal', 'Modification', 'React', 'Land']).optional(),
    name: nameReferenceSchema.optional(),
    color: z.string().min(1).max(40).optional(),
    symbol: z.string().min(1).max(60).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    costAtLeast: z.number().int().min(0).max(99).optional(),
    count: z.number().int().min(1).max(10)
  }),
  z.object({
    kind: z.literal('search_deck_or_hell_to_hand'),
    cardType: z.string().min(1).max(40),
    name: nameReferenceSchema,
    count: z.number().int().min(1).max(10)
  }),
  z.object({
    kind: z.literal('recover_from_hell'),
    player: z.enum(['self', 'opponent']).optional(),
    cardType: z.enum(['Avatar', 'Construct', 'Magic', 'ANY']).optional(),
    magicSubtype: z.enum(['Normal', 'Modification', 'React', 'Land']).optional(),
    name: nameReferenceSchema.optional(),
    alternateNames: z.array(nameReferenceSchema).max(4).optional(),
    color: z.string().min(1).max(40).optional(),
    symbol: z.string().min(1).max(60).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    costAtLeast: z.number().int().min(0).max(99).optional(),
    hospitalRestrict: z.boolean().optional(),
    count: z.number().int().min(1).max(10),
    destination: z.enum(['hand', 'deck_top', 'deck_bottom', 'deck_shuffle', 'banish'])
  }),
  z.object({
    kind: z.literal('banish_from_hell'),
    player: z.enum(['self', 'opponent']).optional(),
    cardType: z.enum(['Avatar', 'Construct', 'Magic', 'ANY']).optional(),
    magicSubtype: z.enum(['Normal', 'Modification', 'React', 'Land']).optional(),
    name: nameReferenceSchema.optional(),
    alternateNames: z.array(nameReferenceSchema).max(4).optional(),
    color: z.string().min(1).max(40).optional(),
    symbol: z.string().min(1).max(60).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    costAtLeast: z.number().int().min(0).max(99).optional(),
    count: z.number().int().min(1).max(10)
  }),
  z.object({
    kind: z.literal('summon_from_hell'),
    cardType: z.literal('Avatar'),
    target: z.enum(['filter', 'source_card']).optional(),
    name: nameReferenceSchema.optional(),
    alternateNames: z.array(nameReferenceSchema).max(4).optional(),
    color: z.string().min(1).max(40).optional(),
    symbol: z.string().min(1).max(60).optional(),
    textBoxIncludes: z.string().min(1).max(120).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    costAtLeast: z.number().int().min(0).max(99).optional(),
    powerAtMost: z.number().int().min(0).max(999).optional(),
    count: z.literal(1),
    rested: z.boolean().default(false)
  }),
  z.object({
    kind: z.literal('summon_from_hand'),
    cardType: z.literal('Avatar').default('Avatar'),
    name: nameReferenceSchema.optional(),
    symbol: z.string().min(1).max(60).optional(),
    color: z.string().min(1).max(40).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    powerAtMost: z.number().int().min(0).max(999).optional(),
    count: z.literal(1).default(1),
    rested: z.boolean().default(false)
  }),
  z.object({
    kind: z.literal('summon_from_deck'),
    cardType: z.literal('Avatar').default('Avatar'),
    name: nameReferenceSchema.optional(),
    symbol: z.string().min(1).max(60).optional(),
    color: z.string().min(1).max(40).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    powerAtMost: z.number().int().min(0).max(999).optional(),
    count: z.literal(1).default(1),
    rested: z.boolean().default(false)
  }),
  z.object({
    kind: z.enum(['destroy_avatar', 'bounce_avatar', 'banish_avatar']),
    target: z.enum(['selected_avatar', 'event_subject', 'attached_host', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']),
    count: z.number().int().min(1).max(6).optional(),
    upTo: z.boolean().optional()
  }),
  z.object({ kind: z.enum(['destroy_construct', 'bounce_construct', 'banish_construct']), target: z.literal('selected_construct') }),
  z.object({ kind: z.literal('return_to_hand'), target: z.enum(['selected_card', 'selected_avatar', 'selected_construct', 'source_avatar']) }),
  z.object({ kind: z.literal('send_to_dark_dimension'), target: z.enum(['selected_card', 'selected_avatar', 'selected_construct', 'source_avatar', 'event_subject']) }),
  z.object({
    kind: z.literal('create_token'),
    name: z.string().min(1).max(120),
    power: z.number().int().min(0).max(999).default(1),
    color: z.string().min(1).max(40).default('ไร้สี'),
    symbol: z.string().min(1).max(60).optional(),
    count: z.number().int().min(1).max(6).default(1),
    rested: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('return_to_deck'),
    target: z.enum(['selected_card', 'source_card', 'random_opponent_hand', 'opponent_hand_reveal']),
    count: z.number().int().min(1).max(20),
    position: z.enum(['shuffle', 'top', 'bottom'])
  }),
  z.object({ kind: z.literal('sacrifice_avatar'), target: z.enum(['selected_avatar', 'source_avatar']) }),
  z.object({
    kind: z.literal('scout_cards'),
    count: z.number().int().min(1).max(20),
    destination: z.enum(['hand', 'hell', 'deck']).optional(),
    deckPosition: z.enum(['top', 'bottom']).optional(),
    selectionMin: z.number().int().min(0).max(20).optional(),
    selectionMax: z.number().int().min(0).max(20).optional(),
    selectionSelector: selectorSchema.optional(),
    unselectedDeckPosition: z.enum(['top', 'bottom', 'shuffle']).optional(),
    topOrderAllowed: z.boolean().optional(),
    bottomOrderAllowed: z.boolean().optional()
  }),
  z.object({ kind: z.literal('mill_self'), count: z.number().int().min(1).max(20) }),
  z.object({ kind: z.literal('mill_cards'), player: z.enum(['self', 'opponent']), count: z.number().int().min(1).max(20) }),
  z.object({ kind: z.literal('discard_cards'), player: z.enum(['self', 'opponent']), count: z.number().int().min(1).max(10), random: z.boolean().optional() }),
  z.object({
    kind: z.literal('set_avatar_rest'),
    target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars', 'all_avatars_except_attacker']),
    rested: z.boolean().default(true),
    toggle: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('blank_avatar_abilities'),
    target: z.enum(['selected_avatar', 'all_field'])
  }),
  z.object({ kind: z.literal('cancel_pending_magic') }),
  z.object({
    kind: z.literal('schedule_delayed_removal'),
    target: z.enum(['source_avatar', 'selected_avatar', 'summoned_avatar', 'attached_host']),
    action: z.enum(['DESTROY_AVATAR', 'BOUNCE_TO_HAND', 'BANISH', 'RETURN_TO_DECK_SHUFFLE']),
    timing: z.enum(['END_OF_CURRENT_TURN', 'END_OF_ANY_TURN', 'OPPONENT_NEXT_END_PHASE']).default('END_OF_CURRENT_TURN')
  }),
  z.object({ kind: z.literal('cancel_attack') }),
  z.object({
    kind: z.literal('cancel_chain_ability'),
    targetScope: z.enum(['ANY_ABILITY', 'LAST_WORDS', 'DECK_TO_HAND_ABILITY']).default('ANY_ABILITY'),
    player: z.enum(['opponent', 'any']).optional()
  }),
  z.object({
    kind: z.literal('reveal_opponent_hand'),
    player: z.literal('opponent').default('opponent')
  }),
  z.object({
    kind: z.literal('grant_keyword'),
    keyword: z.string().min(1).max(40),
    target: z.enum(['selected_avatar', 'source_avatar', 'all_own_avatars', 'all_opponent_avatars']),
    expiresAtTurnNumberOffset: z.number().int().min(1).max(99).optional()
  }),
  z.object({ kind: z.literal('relocate_to_magic_zone'), target: z.enum(['selected_avatar', 'source_avatar']) }),
  z.object({ kind: z.literal('schedule_delayed_self_summon') }),
  z.object({ kind: z.literal('swap_cost_power'), target: z.literal('selected_avatar'), duration: z.literal('END_OF_BATTLE') }),
  z.object({ kind: z.literal('destroy_magic_or_land_card') }),
  z.object({ kind: z.literal('bounce_from_magic_zone'), target: z.literal('selected_avatar') }),
  z.object({ kind: z.literal('suppress_ready_after_attack') }),
  z.object({
    kind: z.literal('grant_destruction_shield'),
    target: z.enum(['selected_avatar', 'source_avatar', 'selected_construct', 'all_own_avatars']).optional(),
    attackerPowerLessThan: z.number().int().min(0).max(999).optional(),
    sourceCardType: z.literal('Magic').optional(),
    combatOnly: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('grant_control_change_immunity'),
    target: z.enum(['selected_avatar', 'source_avatar']).optional()
  }),
  z.object({
    kind: z.literal('declare_alternative_win'),
    winner: z.enum(['self', 'opponent']).default('self'),
    reason: z.string().min(1).max(200)
  }),
  z.object({
    kind: z.literal('equip_modification'),
    source: z.literal('source_card').default('source_card'),
    fromZone: z.enum(['hand', 'hell', 'any']).optional(),
    controller: z.enum(['self', 'opponent', 'any']).optional(),
    symbol: z.string().min(1).max(60).optional(),
    name: nameReferenceSchema.optional(),
    color: z.string().min(1).max(40).optional(),
    costAtMost: z.number().int().min(0).max(20).optional(),
    costAtLeast: z.number().int().min(0).max(20).optional(),
    textBoxIncludes: z.string().min(1).max(120).optional(),
    countsAsModificationMagic: z.boolean().optional()
  })
] as const;

const leafEffectSchema = z.discriminatedUnion('kind', leafEffectVariants);

const ifConditionEffectSchema = z.object({
  kind: z.literal('if_condition'),
  conditions: z.array(conditionSchema).min(1).max(4),
  thenEffects: z.array(leafEffectSchema).min(1).max(6),
  elseEffects: z.array(leafEffectSchema).max(6).optional()
});

const rollDiceEffectSchema = z.object({
  kind: z.literal('roll_dice'),
  count: z.number().int().min(1).max(2).default(1),
  mode: z.enum(['even_odd', 'exact', 'at_least', 'scale_power', 'scale_scout']).default('even_odd'),
  targetValue: z.number().int().min(1).max(6).optional(),
  onMatchEffects: z.array(leafEffectSchema).max(6).optional(),
  onMissEffects: z.array(leafEffectSchema).max(6).optional(),
  target: z.enum(['source_avatar', 'selected_avatar']).optional(),
  duration: z.enum(['END_OF_BATTLE', 'END_OF_TURN', 'NEXT_DRAW_PHASE', 'PERMANENT']).optional(),
  destination: z.enum(['hand', 'deck_top', 'deck_bottom', 'hell']).optional()
});

const guessTopDeckEffectSchema = z.object({
  kind: z.literal('guess_top_deck'),
  player: z.enum(['self', 'opponent']).default('opponent'),
  scoutCount: z.number().int().min(1).max(5).default(1),
  onMatchEffects: z.array(leafEffectSchema).max(6).default([]),
  onMissEffects: z.array(leafEffectSchema).max(6).default([])
});

const nonModalEffectSchema = z.discriminatedUnion('kind', [
  ...leafEffectVariants,
  ifConditionEffectSchema,
  rollDiceEffectSchema,
  guessTopDeckEffectSchema
]);

/** Mirrors `ContinuousPowerEffect` from types.ts — no new aura primitives. */
const continuousPowerEffectSchema = z.object({
  layer: z.union([z.literal(1), z.literal(2)]),
  powerMod: z.number().int().min(-999).max(999),
  costMod: z.number().int().min(-20).max(20).optional(),
  symbolMod: z.string().min(1).max(60).optional(),
  targetCardType: z.enum(['Avatar', 'Construct', 'Life']).optional(),
  targetController: z.enum(['SOURCE_CONTROLLER', 'OPPONENT', 'ANY']).optional(),
  targetSymbol: z.string().min(1).max(60).optional(),
  targetSymbols: z.array(z.string().min(1).max(60)).max(8).optional(),
  targetNameIncludes: z.string().min(1).max(120).optional(),
  targetColor: z.string().min(1).max(40).optional(),
  targetTextIncludes: z.string().min(1).max(120).optional(),
  targetMaxCost: z.number().int().min(0).max(20).optional(),
  targetSelf: z.boolean().optional(),
  excludeSelf: z.boolean().optional(),
  onlyAttachedHost: z.boolean().optional(),
  onlyDuringTurn: z.enum(['self', 'opponent']).optional(),
  onlyDuringOwnBattlePhase: z.boolean().optional(),
  grantKeyword: z.string().min(1).max(40).optional(),
  grantKeywords: z.array(z.string().min(1).max(40)).max(6).optional(),
  symbolAdd: z.string().min(1).max(60).optional(),
  perFaceUpLifePower: z.number().int().min(-99).max(99).optional(),
  perSymbolCountPower: z.object({
    symbol: z.string().min(1).max(60),
    amount: z.number().int().min(-99).max(99),
    controller: z.enum(['self', 'opponent', 'any']).optional()
  }).optional(),
  perHellNamedUniquePower: z.object({
    nameIncludes: z.string().min(1).max(120).optional(),
    symbol: z.string().min(1).max(60).optional(),
    cardType: z.enum(['Avatar', 'Magic', 'Construct']).optional(),
    amount: z.number().int().min(-99).max(99),
    uniqueNames: z.boolean().optional()
  }).optional(),
  overridePowerIfHostNamed: z.object({
    name: z.string().min(1).max(120),
    powerMod: z.number().int().min(-999).max(999)
  }).optional(),
  requiresAllyNamed: z.string().min(1).max(120).optional(),
  requiresCritical: z.boolean().optional(),
  requiresLandNamed: z.string().min(1).max(120).optional(),
  requiresOpponentFaceDownLife: z.boolean().optional(),
  requiresDistinctColorsOnField: z.number().int().min(1).max(10).optional(),
  requiresUniqueSymbolsMinAvatars: z.number().int().min(1).max(10).optional(),
  requiresHellCount: z.object({
    count: z.number().int().min(1).max(50),
    cardType: z.enum(['Avatar', 'Magic', 'Construct']).optional(),
    symbol: z.string().min(1).max(60).optional(),
    nameIncludes: z.string().min(1).max(120).optional(),
    uniqueNames: z.boolean().optional(),
    controller: z.enum(['self', 'opponent']).optional()
  }).optional(),
  cannotAttack: z.boolean().optional(),
  cannotBeAttackTarget: z.boolean().optional(),
  replaceDestructionForAllyNamed: z.string().min(1).max(120).optional(),
  revealOpponentTopDeck: z.boolean().optional()
});

export const modalOptionClauseSchema = z.strictObject({
  sourceText: z.string().min(1).max(2000),
  timing: timingSchema.optional(),
  cost: costSchema.nullable().optional(),
  conditions: z.array(conditionSchema).max(6).default([]),
  selector: selectorSchema.nullable().optional(),
  effects: z.array(nonModalEffectSchema).max(8).default([]),
  continuousEffects: z.array(continuousPowerEffectSchema).max(4).default([]),
  unresolved: z.array(z.string().min(1).max(200)).max(8).default([])
});

const effectSchema = z.discriminatedUnion('kind', [
  ...leafEffectVariants,
  ifConditionEffectSchema,
  rollDiceEffectSchema,
  guessTopDeckEffectSchema,
  z.object({
    kind: z.literal('modal_choice'),
    promptLabel: z.string().min(1).max(200),
    options: z.array(z.array(modalOptionClauseSchema).min(1).max(4)).min(2).max(6),
    executeAllIf: conditionSchema.optional()
  })
]);

export const aiEffectClauseSchema = z.strictObject({
  sourceText: z.string().min(1).max(2000),
  timing: timingSchema.optional(),
  cost: costSchema.nullable().optional(),
  conditions: z.array(conditionSchema).max(6).default([]),
  selector: selectorSchema.nullable().optional(),
  effects: z.array(effectSchema).max(8).default([]),
  continuousEffects: z.array(continuousPowerEffectSchema).max(4).default([]),
  unresolved: z.array(z.string().min(1).max(200)).max(8).default([])
});

export const aiEffectAstSchema = z.strictObject({
  status: z.literal('COMPILE_CANDIDATE'),
  printId: z.string().min(1).max(40),
  clauses: z.array(aiEffectClauseSchema).max(12),
  unsupportedReasons: z.array(z.string().min(1).max(200)).max(12).default([])
});

export type ModalOptionClause = z.infer<typeof modalOptionClauseSchema>;
export type AiEffectClause = z.infer<typeof aiEffectClauseSchema>;
export type AiEffectAst = z.infer<typeof aiEffectAstSchema>;

/** Final compile status computed by the server, never trusted from the model. */
export type CompileStatus = 'COMPILE_CANDIDATE' | 'NEEDS_MANUAL';

export interface CompiledEffectAst {
  printId: string;
  schemaVersion: string;
  ruleVersion: string;
  status: CompileStatus;
  fullySupported: boolean;
  clauses: AiEffectClause[];
  unsupportedReasons: string[];
}

/** Flat result shape — see the `strict: false` note on `GeminiTextResult`. */
export type AstValidationResult = { ok: boolean; ast?: CompiledEffectAst; reason?: string };

/** Normalization shared by the prompt input and the grounding check. */
export function normalizeCardText(text: string): string {
  return text.normalize('NFC').replace(/<br\s*\/?\s*>/gi, '\n').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Phase 11.1 — Deterministic 3-Layer Semantic Completeness Gate
// ---------------------------------------------------------------------------

/**
 * Strips parenthetical reminder text `(...)` (e.g. Thai keyword explanations
 * such as `(เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost)`) without
 * altering surrounding functional text.
 */
export function stripReminderText(text: string): string {
  let cleaned = text.normalize('NFC').replace(/<br\s*\/?\s*>/gi, '\n');
  let prev = '';
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned.replace(/\([^()]*\)/g, ' ');
  }
  return cleaned
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(line => line.length > 0)
    .join('\n');
}

function normalizeInlineText(text: string): string {
  return stripReminderText(text).replace(/\s+/g, ' ').trim();
}

const STANDALONE_KEYWORD_LINE_RE = /^(?:ลูกฮึด|โล่มนุษย์|ทะลวง|ปักหลัก|โจมตีเร็ว|ต้านทาน|ซ่อนเร้น|บิน|ดูดเลือด|ป้องกัน|ดับเบิ้ลแอทแทค|Double\s*Attack)$/i;

/**
 * Layer 1 segmentation: extracts meaningful functional clauses from card text
 * after removing parenthetical reminder text `(...)`.
 */
function extractFunctionalClauses(rawCardText: string): string[] {
  const stripped = stripReminderText(rawCardText);
  if (!stripped) return [];
  const rawLines = stripped
    .split(/\n+/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !STANDALONE_KEYWORD_LINE_RE.test(line));

  const clauses: string[] = [];
  for (const line of rawLines) {
    // Also split concatenated ability headers placed on a single line.
    const parts = line
      .split(/(?<!เทิร์นละครั้ง)\s+(?=(?:เทิร์นละครั้ง\s+(?:สั่งใช้|อัตโนมัติ|เลือกปฏิบัติ)|(?:จุติ|คำสั่งเสีย|ต่อเนื่อง|เทิร์นละครั้ง|อัตโนมัติ|สั่งใช้)\s*:))/)
      .map(part => part.trim())
      .filter(part => part.length > 0);
    clauses.push(...parts);
  }
  return clauses;
}

/**
 * Removes covered `sourceText` spans from a functional clause and checks
 * whether any meaningful functional text was silently dropped.
 */
function hasMeaningfulUncoveredText(functionalClause: string, coveredSpans: string[]): boolean {
  let remainder = functionalClause;
  // Sort longest spans first so nested modal option spans don't fragment a parent span.
  const sortedSpans = [...coveredSpans].sort((a, b) => b.length - a.length);
  for (const span of sortedSpans) {
    if (!span) continue;
    if (span.includes(remainder)) return false;
    const idx = remainder.indexOf(span);
    if (idx !== -1) {
      remainder = `${remainder.slice(0, idx)} ${remainder.slice(idx + span.length)}`.replace(/\s+/g, ' ').trim();
    }
  }
  // Strip pure structural connectors, numbering, and punctuation.
  const stripped = remainder
    .replace(/เลือกปฏิบัติ\s*:?/g, ' ')
    .replace(/(?:^|\s)\d+\)\s*/g, ' ')
    .replace(/^(?:และ|หรือ|แล้ว|จากนั้น|หลังจากนั้น|:|,|\.|;|\s)+/g, '')
    .replace(/(?:และ|หรือ|แล้ว|จากนั้น|หลังจากนั้น|:|,|\.|;|\s)+$/g, '')
    .replace(/[:.,;()\-–—\s]+/g, '')
    .trim();
  return stripped.length > 0;
}

type AstClauseLike = AiEffectClause | ModalOptionClause;
type AnyAstEffect = AiEffectClause['effects'][number] | ModalOptionClause['effects'][number];

function flattenClauseEffects(clause: AstClauseLike): AnyAstEffect[] {
  const out: AnyAstEffect[] = [];
  const visit = (effect: AnyAstEffect) => {
    out.push(effect);
    if (effect.kind === 'if_condition') {
      effect.thenEffects.forEach(visit);
      effect.elseEffects?.forEach(visit);
    } else if (effect.kind === 'roll_dice') {
      effect.onMatchEffects?.forEach(visit);
      effect.onMissEffects?.forEach(visit);
    } else if (effect.kind === 'guess_top_deck') {
      effect.onMatchEffects.forEach(visit);
      effect.onMissEffects.forEach(visit);
    } else if (effect.kind === 'modal_choice') {
      for (const branch of effect.options) {
        for (const optClause of branch) {
          optClause.effects.forEach(visit);
        }
      }
    }
  };
  clause.effects.forEach(visit);
  return out;
}

function collectAllConditions(clause: AstClauseLike): AiEffectClause['conditions'] {
  const out: AiEffectClause['conditions'] = [...clause.conditions];
  for (const effect of clause.effects) {
    if (effect.kind === 'if_condition') {
      out.push(...effect.conditions);
    } else if (effect.kind === 'modal_choice') {
      if (effect.executeAllIf) out.push(effect.executeAllIf);
      for (const branch of effect.options) {
        for (const optClause of branch) {
          out.push(...collectAllConditions(optClause));
        }
      }
    }
  }
  return out;
}

/** Splits a normalized clause at its pre-effect colon outside quotation marks. */
function splitClauseAtColon(text: string): { beforeColon: string; afterColon: string; hasColon: boolean } {
  const colonIndices: number[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && (ch === ':' || ch === '：')) {
      colonIndices.push(i);
    }
  }
  if (colonIndices.length === 0) {
    return { beforeColon: '', afterColon: text.trim(), hasColon: false };
  }
  let splitIdx = colonIndices[0];
  // Handle printed BOT double-colon headers like "จุติ : ทิ้งการ์ดจากบนมือ 1 ใบ : <effect>"
  // without ever splitting across modal "เลือกปฏิบัติ : 1) ...".
  if (colonIndices.length >= 2) {
    const firstPart = text.slice(0, colonIndices[0]).trim();
    const middlePart = text.slice(colonIndices[0] + 1, colonIndices[1]).trim();
    if (
      /^(?:เทิร์นละครั้ง\s*|สั่งใช้\s*|อัตโนมัติ\s*|จุติ\s*|คำสั่งเสีย\s*)+$/.test(firstPart) &&
      !/เลือกปฏิบัติ|\b1\)/.test(middlePart)
    ) {
      splitIdx = colonIndices[1];
    }
  }
  return {
    beforeColon: text.slice(0, splitIdx).trim(),
    afterColon: text.slice(splitIdx + 1).trim(),
    hasColon: true
  };
}

/**
 * Phase 12.1 — Passive/trigger-header ธรณีสูบ patterns (DECK_MILLED event headers),
 * strictly disjoint from active Mill Cost phrases ("ธรณีสูบ N ใบ :", "ทำการธรณีสูบ N ใบ :").
 */
const PASSIVE_MILL_TRIGGER_HEADER_RE =
  /เมื่อ[^,:]{0,90}?(?:(?:ถูกส่งลงนรก|ตกนรก)ด้วยผลของ\s*ธรณีสูบ|ถูก\s*ธรณีสูบ|มีการ\s*ธรณีสูบ)|เมื่อ(?:อีกฝ่าย|ฝ่ายตรงข้าม|เรา|ฝ่ายเรา|ผู้เล่น)[^,:]{0,30}?ทำการ\s*ธรณีสูบ(?!\s*\d)|(?:ถ้า|หาก)\s*(?:การ์ด|Avatar|Construct|Magic)[^,:]{0,45}?(?:(?:ถูกส่งลงนรก|ตกนรก)ด้วยผลของ\s*ธรณีสูบ|ถูก\s*ธรณีสูบ)/g;

type SemanticActionCategory =
  | 'draw'
  | 'destroy_avatar'
  | 'destroy_construct'
  | 'destroy_magic_or_land'
  | 'destroy_generic'
  | 'banish'
  | 'bounce'
  | 'search_deck'
  | 'recover_hell'
  | 'summon'
  | 'return_deck'
  | 'modify_power'
  | 'discard'
  | 'mill'
  | 'scout'
  | 'flip_life'
  | 'rest_wake'
  | 'change_control'
  | 'change_symbol'
  | 'change_name'
  | 'blank_abilities'
  | 'cancel_magic'
  | 'cancel_attack'
  | 'cancel_ability'
  | 'reveal_hand'
  | 'create_token'
  | 'roll_dice'
  | 'modal_choice'
  | 'alternative_win'
  | 'sacrifice'
  | 'destruction_shield'
  | 'control_immunity';

interface DetectedAction {
  category: SemanticActionCategory;
  pos: number;
}

/**
 * Strips negated/protected/trigger-event phrases so passive or negated verbs
 * (e.g. "ไม่ถูกทำลายจากการต่อสู้", "เมื่อ Avatar ใบอื่นถูกทำลาย") are never
 * mistaken for required positive actions.
 */
function sanitizeBodyForPositiveActions(body: string): string {
  return body
    // Strip leading timing headers when no colon is present
    .replace(/^(?:เทิร์นละครั้ง\s*)?(?:สั่งใช้|อัตโนมัติ|ต่อเนื่อง|จุติ|คำสั่งเสีย)\s+/g, match => ' '.repeat(match.length))
    // Strip trigger subclauses ("เมื่อ ... ถูกทำลาย / โจมตี / ต่อสู้ / ถูกธรณีสูบ ...")
    .replace(PASSIVE_MILL_TRIGGER_HEADER_RE, match => ' '.repeat(match.length))
    .replace(
      /เมื่อ[^:,]{0,80}?(?:ถูกทำลาย(?:จากการต่อสู้|จากความสามารถ)?|ถูกเนรเทศ|ถูกส่งลงนรก|ถูกอัญเชิญ|ออกจากสนาม|ประกาศโจมตี|โจมตี|จบการต่อสู้|ต่อสู้|เป็นเป้าหมายการโจมตี)/g,
      match => ' '.repeat(match.length)
    )
    // Strip destruction prevention / immunity ("จะไม่ถูกทำลาย...", "ไม่ถูกทำลาย...", "ป้องกันการถูกทำลาย")
    .replace(/(?:จะ)?ไม่(?:สามารถ)?ถูกทำลาย(?:จากการต่อสู้|จากความสามารถ|ได้)?/g, match => ' '.repeat(match.length))
    .replace(/ป้องกันการถูกทำลาย/g, match => ' '.repeat(match.length))
    // Strip control-change immunity ("ไม่สามารถเปลี่ยนการควบคุม", "จะไม่ถูกเปลี่ยนการควบคุม")
    .replace(/(?:จะ)?ไม่(?:สามารถ)?(?:ถูก)?เปลี่ยนการควบคุม(?:ได้)?/g, match => ' '.repeat(match.length))
    // Strip self-destruction replacement phrasing ("สามารถทำลายการ์ดใบนี้ที่อยู่บนสนามแทนได้") after detectRequiredActions captures it as destruction_shield
    .replace(/(?:สามารถ)?ทำลาย(?:การ์ด|Avatar)ใบนี้[^:,\n]*แทน(?:ได้)?/g, match => ' '.repeat(match.length))
    // Strip other negated prohibitions ("ไม่สามารถอัญเชิญ / เนรเทศ / โจมตี / จั่ว / ทิ้ง / ออกจากสนาม")
    .replace(/(?:จะ)?ไม่สามารถ(?:ถูก)?(?:เนรเทศ|อัญเชิญ|โจมตี|จั่ว|ทิ้ง|ทำลาย|เลือกเป้าหมาย|สั่งใช้|ออกจากสนาม)[^,\n]{0,25}?/g, match => ' '.repeat(match.length))
    .replace(/จะไม่ออกจากสนาม/g, match => ' '.repeat(match.length))
    // Strip pure shuffle reminder after search/scout
    .replace(/การ์ดที่เหลือนำกลับเข้า\s*Deck(?:\s*แล้วสับ)?/g, match => ' '.repeat(match.length))
    .replace(/(?:ถ้า|หาก)\s*อัญเชิญ\s*จาก\s*Deck\s*ให้สับ\s*Deck/g, match => ' '.repeat(match.length))
    // Strip conditional premise before "ให้" so premise nouns/verbs aren't treated as required actions
    .replace(/(?:^|[\s,])(?:ถ้า|หาก)[^:,]{1,70}?ให้(?=\s)/g, match => ' '.repeat(match.length));
}

function detectRequiredActions(effectBody: string): DetectedAction[] {
  const detected: DetectedAction[] = [];
  const pushUnique = (category: SemanticActionCategory, pos: number) => {
    const existing = detected.find(item => item.category === category);
    if (!existing) {
      detected.push({ category, pos });
    } else if (pos < existing.pos) {
      existing.pos = pos;
    }
  };

  // Detect positive immunity/shield/replacement actions BEFORE stripping negation/replacement phrases
  const shieldRe = /(?:จะ)?ไม่(?:สามารถ)?ถูกทำลาย(?:จากการต่อสู้|จากความสามารถ)?|ป้องกันการถูกทำลาย|ทำลาย(?:การ์ด|Avatar)ใบนี้[^:,\n]*แทน/g;
  const bodyWithoutTriggers = effectBody.replace(
    /เมื่อ[^:,]{0,80}?(?:จะ)?ถูกทำลาย(?:จากการต่อสู้|จากความสามารถ)?/g,
    match => ' '.repeat(match.length)
  );
  let m: RegExpExecArray | null;
  if ((m = shieldRe.exec(bodyWithoutTriggers)) !== null) {
    pushUnique('destruction_shield', m.index);
  }
  const controlImmunityRe = /(?:จะ)?ไม่(?:สามารถ)?(?:ถูก)?เปลี่ยนการควบคุม/g;
  if ((m = controlImmunityRe.exec(bodyWithoutTriggers)) !== null) {
    pushUnique('control_immunity', m.index);
  }

  const clean = sanitizeBodyForPositiveActions(effectBody);

  const scan = (re: RegExp, category: SemanticActionCategory) => {
    re.lastIndex = 0;
    const match = re.exec(clean);
    if (match) pushUnique(category, match.index);
  };

  scan(/เลือกปฏิบัติ/g, 'modal_choice');
  scan(/จั่ว(?:การ์ด)?/g, 'draw');

  // Destruction: distinguish object type when explicit, never matching passive "ถูกทำลาย"
  const destroyRe = /(?<!ถูก)ทำลาย(?:\s*(?:การ์ด\s*)?(Avatar|Construct|Land\s*Magic|Magic|Land))?/gi;
  while ((m = destroyRe.exec(clean)) !== null) {
    const kindWord = (m[1] ?? '').toLowerCase();
    if (kindWord === 'avatar') pushUnique('destroy_avatar', m.index);
    else if (kindWord === 'construct') pushUnique('destroy_construct', m.index);
    else if (kindWord.includes('magic') || kindWord.includes('land')) pushUnique('destroy_magic_or_land', m.index);
    else pushUnique('destroy_generic', m.index);
  }

  scan(/(?<!ถูก)เนรเทศ|(?:ส่ง|นำ)[^:,]{0,45}?(?:ไปยัง|เข้าสู่|เข้า|ไป)?\s*(?:มิติดำ|มิติมืด)/g, 'banish');
  scan(/ค้น(?:หา)?(?:\s*ใน)?\s*Deck|(?:นำ|เลือก)[^:,]{0,55}?จาก(?:\s*ใน)?\s*Deck[^:,]{0,40}?(?:ขึ้น(?:บน)?มือ|เข้ามือ)/gi, 'search_deck');
  scan(
    /(?:นำ|คืน|เก็บ|เลือก)[^:,]{0,55}?(?:จาก(?:\s*ใน)?\s*นรก|ในนรก[^:,]{0,30}?)(?:กลับ(?:ขึ้น)?(?:บน)?มือ|ขึ้น(?:บน)?มือ|เข้ามือ|กลับ(?:เข้า)?(?:ใต้|บน)?\s*Deck)|(?:จาก(?:\s*ใน)?\s*นรก|ในนรก)[^:,]{0,45}?(?:นำ(?:การ์ด(?:ใบนั้น|ที่เลือก)?)?\s*)?(?:กลับ(?:ขึ้น)?(?:บน)?มือ|ขึ้น(?:บน)?มือ|เข้ามือ|กลับ(?:เข้า)?(?:ใต้|บน)?\s*Deck)/gi,
    'recover_hell'
  );
  scan(/(?<!ถูก)อัญเชิญ/g, 'summon');
  scan(/(?:สร้าง|เรียก|วาง)\s*(?:Token|โทเคน)/gi, 'create_token');

  // Bounce (return from field to hand — exclude Deck/Hell searches/recoveries, including preceding Hell/Deck zone text)
  const bounceRe = /(?:นำ|ส่ง|คืน)([^:,]{0,50}?)(?:กลับ(?:ขึ้น)?(?:บน)?มือ)/g;
  while ((m = bounceRe.exec(clean)) !== null) {
    const contextSlice = clean.slice(Math.max(0, m.index - 65), m.index + m[0].length);
    if (!/(?:Deck|นรก)/i.test(contextSlice)) {
      pushUnique('bounce', m.index);
    }
  }

  // Return to deck (excluding scout remainder already stripped and Hell recoveries already tracked)
  const returnDeckRe = /(?:นำ|ส่ง|คืน)([^:,]{0,50}?)(?:กลับ(?:เข้า)?(?:ใต้|บน)?\s*Deck|เข้า(?:ใต้|บน)?\s*Deck)|(?:วาง|ไป)(?:ไว้)?(?:ใบ)?(?:บนสุด|ใต้สุด)ของ\s*Deck/gi;
  while ((m = returnDeckRe.exec(clean)) !== null) {
    const contextSlice = clean.slice(Math.max(0, m.index - 65), m.index + m[0].length);
    if (!/นรก/.test(contextSlice)) {
      pushUnique('return_deck', m.index);
    }
  }

  scan(/POWER\s*(?:[+-]\s*\d+|เพิ่มขึ้น|ลดลง|กลายเป็น|เป็น\s*\d+|สลับ)|สลับ\s*Cost\s*กับ\s*POWER/gi, 'modify_power');
  scan(/ทิ้งการ์ด(?:บนมือ)?|บังคับ(?:ให้)?(?:อีกฝ่าย|ฝ่ายตรงข้าม)?ทิ้ง|ฝ่ายตรงข้ามทิ้ง/g, 'discard');
  scan(/ธรณีสูบ|ส่งการ์ด(?:ใบบนสุด)?จาก\s*Deck\s*(?:ลงนรก|ตกนรก)/gi, 'mill');
  scan(/สอดแนม|ดูการ์ด(?:ใบบนสุด)?(?:จาก)?\s*Deck/gi, 'scout');
  scan(/(?:หงาย|คว่ำ)\s*(?:การ์ด\s*)?LIFE/gi, 'flip_life');
  scan(/เปลี่ยน\s*สภาพ[^:,]{0,35}?(?:นอน|ตื่น)|เปลี่ยน\s*สภาพ\s*Avatar|ทำให้[^:,]{0,35}?(?:นอน|ตื่น)|ไม่สามารถตื่นได้/g, 'rest_wake');
  scan(/(?:เปลี่ยนการควบคุม|ควบคุม(?:การ์ด|Avatar))/gi, 'change_control');
  scan(/(?:เปลี่ยน|เพิ่ม|สูญเสีย|ลบ)\s*Symbol/gi, 'change_symbol');
  scan(/(?:เปลี่ยนชื่อ|ถือว่ามีชื่อ)/g, 'change_name');
  scan(/(?:ยกเลิกความสามารถ|สูญเสียความสามารถ|ไร้ความสามารถ)/g, 'blank_abilities');
  scan(/(?:ยกเลิก(?:ผลของ)?(?:การ์ด\s*)?Magic|ยกเลิกการร่าย)/gi, 'cancel_magic');
  scan(/ยกเลิก(?:การประกาศโจมตี|การโจมตี)/g, 'cancel_attack');
  scan(/ยกเลิก(?:ผล)?ความสามารถ(?:นั้น|ของ)/g, 'cancel_ability');
  scan(/ดูการ์ดบนมือ(?:ของ)?(?:ฝ่ายตรงข้าม|อีกฝ่าย)/g, 'reveal_hand');
  scan(/ทอย(?:ลูก)?เต๋า/g, 'roll_dice');
  scan(/(?:ชนะเกมทันที|เป็นผู้ชนะทันที|ชนะการแข่งขันทันที)/g, 'alternative_win');
  scan(/เซ่นไหว้/g, 'sacrifice');

  return detected.sort((a, b) => a.pos - b.pos);
}

function effectMatchesActionCategory(effect: AnyAstEffect, category: SemanticActionCategory): boolean {
  switch (category) {
    case 'draw':
      return effect.kind === 'draw_self' || effect.kind === 'draw_cards';
    case 'destroy_avatar':
      return (
        effect.kind === 'destroy_avatar' ||
        effect.kind === 'schedule_avatar_destruction' ||
        effect.kind === 'sacrifice_avatar' ||
        (effect.kind === 'schedule_delayed_removal' && effect.action === 'DESTROY_AVATAR')
      );
    case 'destroy_construct':
      return effect.kind === 'destroy_construct';
    case 'destroy_magic_or_land':
      return effect.kind === 'destroy_magic_or_land_card';
    case 'destroy_generic':
      return (
        effect.kind === 'destroy_avatar' ||
        effect.kind === 'destroy_construct' ||
        effect.kind === 'destroy_magic_or_land_card' ||
        effect.kind === 'schedule_avatar_destruction' ||
        effect.kind === 'sacrifice_avatar' ||
        (effect.kind === 'schedule_delayed_removal' && effect.action === 'DESTROY_AVATAR')
      );
    case 'banish':
      return (
        effect.kind === 'banish_avatar' ||
        effect.kind === 'banish_construct' ||
        effect.kind === 'banish_from_hell' ||
        effect.kind === 'send_to_dark_dimension' ||
        (effect.kind === 'recover_from_hell' && effect.destination === 'banish') ||
        (effect.kind === 'schedule_delayed_removal' && effect.action === 'BANISH')
      );
    case 'bounce':
      return (
        effect.kind === 'bounce_avatar' ||
        effect.kind === 'bounce_construct' ||
        effect.kind === 'bounce_from_magic_zone' ||
        effect.kind === 'return_to_hand' ||
        (effect.kind === 'schedule_delayed_removal' && effect.action === 'BOUNCE_TO_HAND')
      );
    case 'search_deck':
      return (
        effect.kind === 'search_deck' ||
        effect.kind === 'search_deck_to_hand' ||
        effect.kind === 'search_deck_or_hell_to_hand' ||
        effect.kind === 'scout_cards'
      );
    case 'recover_hell':
      return (
        effect.kind === 'recover_from_hell' ||
        effect.kind === 'search_deck_or_hell_to_hand' ||
        effect.kind === 'return_to_hand' ||
        effect.kind === 'return_to_deck'
      );
    case 'summon':
      return (
        effect.kind === 'summon_from_hell' ||
        effect.kind === 'summon_from_hand' ||
        effect.kind === 'summon_from_deck' ||
        effect.kind === 'create_token' ||
        effect.kind === 'schedule_delayed_self_summon'
      );
    case 'return_deck':
      return (
        effect.kind === 'return_to_deck' ||
        effect.kind === 'scout_cards' ||
        (effect.kind === 'recover_from_hell' &&
          (effect.destination === 'deck_top' || effect.destination === 'deck_bottom' || effect.destination === 'deck_shuffle')) ||
        (effect.kind === 'schedule_delayed_removal' && effect.action === 'RETURN_TO_DECK_SHUFFLE')
      );
    case 'modify_power':
      return (
        effect.kind === 'modify_power' ||
        effect.kind === 'set_power' ||
        effect.kind === 'swap_cost_power' ||
        (effect.kind === 'roll_dice' && effect.mode === 'scale_power')
      );
    case 'discard':
      return effect.kind === 'discard_cards';
    case 'mill':
      return effect.kind === 'mill_self' || effect.kind === 'mill_cards' || (effect.kind === 'scout_cards' && effect.destination === 'hell');
    case 'scout':
      return (
        effect.kind === 'scout_cards' ||
        effect.kind === 'guess_top_deck' ||
        (effect.kind === 'roll_dice' && effect.mode === 'scale_scout')
      );
    case 'flip_life':
      return effect.kind === 'flip_life';
    case 'rest_wake':
      return effect.kind === 'set_avatar_rest' || effect.kind === 'suppress_ready_after_attack';
    case 'change_control':
      return effect.kind === 'change_control';
    case 'change_symbol':
      return effect.kind === 'change_symbol';
    case 'change_name':
      return effect.kind === 'change_name';
    case 'blank_abilities':
      return effect.kind === 'blank_avatar_abilities' || effect.kind === 'cancel_chain_ability';
    case 'cancel_magic':
      return effect.kind === 'cancel_pending_magic';
    case 'cancel_attack':
      return effect.kind === 'cancel_attack';
    case 'cancel_ability':
      return effect.kind === 'cancel_chain_ability' || effect.kind === 'blank_avatar_abilities';
    case 'reveal_hand':
      return effect.kind === 'reveal_opponent_hand';
    case 'create_token':
      return effect.kind === 'create_token';
    case 'roll_dice':
      return effect.kind === 'roll_dice';
    case 'modal_choice':
      return effect.kind === 'modal_choice';
    case 'alternative_win':
      return effect.kind === 'declare_alternative_win';
    case 'sacrifice':
      return effect.kind === 'sacrifice_avatar' || effect.kind === 'destroy_avatar';
    case 'destruction_shield':
      return effect.kind === 'grant_destruction_shield' || effect.kind === 'grant_keyword';
    case 'control_immunity':
      return effect.kind === 'grant_control_change_immunity';
  }
}

function clauseSatisfiesActionCategory(clause: AstClauseLike, allEffects: AnyAstEffect[], category: SemanticActionCategory): boolean {
  if (allEffects.some(effect => effectMatchesActionCategory(effect, category))) return true;
  if (category === 'modify_power') {
    return clause.continuousEffects.some(
      ce =>
        ce.powerMod !== 0 ||
        ce.perFaceUpLifePower !== undefined ||
        ce.perSymbolCountPower !== undefined ||
        ce.perHellNamedUniquePower !== undefined ||
        ce.overridePowerIfHostNamed !== undefined
    );
  }
  if (category === 'change_symbol') {
    return clause.continuousEffects.some(ce => Boolean(ce.symbolMod || ce.symbolAdd));
  }
  if (category === 'destruction_shield' || category === 'control_immunity') {
    return clause.continuousEffects.length > 0;
  }
  return false;
}

type ExpectedCostKind = NonNullable<AiEffectClause['cost']>['kind'] | 'UNSUPPORTED_COST';

function detectRequiredCost(beforeColon: string): ExpectedCostKind | null {
  if (!beforeColon) return null;
  // Strip timing/trigger headers and condition clauses from pre-colon text.
  // Phase 12.1: strip passive/trigger-header ธรณีสูบ phrases BEFORE checking for
  // active Mill Cost ("ธรณีสูบ N ใบ :", "ทำการธรณีสูบ N ใบ :", "จุติ ธรณีสูบ 9 ใบ :").
  const cleaned = beforeColon
    .replace(/^(?:เทิร์นละครั้ง\s*|สั่งใช้\s*(?:จาก(?:ใน\s*)?นรก\s*)?|อัตโนมัติ\s*|ต่อเนื่อง\s*|จุติ\s*|คำสั่งเสีย\s*|เลือกปฏิบัติ\s*)+/g, '')
    .replace(/ในช่วง\s*(?:Draw|Main|Battle|End)\s*Phase/gi, '')
    .replace(PASSIVE_MILL_TRIGGER_HEADER_RE, '')
    .replace(
      /เมื่อ[^,]{0,90}?(?:ถูกทำลาย(?:จากการต่อสู้|จากความสามารถ)?|ถูกเนรเทศ|ถูกส่งลงนรก|ถูกอัญเชิญ|ออกจากสนาม|ประกาศโจมตี|โจมตี|จบการต่อสู้|ต่อสู้|เป็นเป้าหมายการโจมตี|เข้าสู่สนาม)/g,
      ''
    )
    .replace(/^(?:ถ้า|หาก|ตราบเท่าที่).*$/g, '')
    .trim();

  if (!cleaned) return null;

  if (/ทำลาย\s*Avatar[^,]{0,30}?Magic\s*Zone/i.test(cleaned)) return 'destroy_avatar_in_magic_zone';
  if (/ทิ้ง(?:การ์ด|Avatar|Construct|Magic|\s*บนมือ)/i.test(cleaned)) return 'discard_from_hand';
  if (/เซ่นไหว้|ส่ง\s*Avatar[^,]{0,35}?(?:ลงนรก|ตกนรก)/i.test(cleaned)) return 'sacrifice_avatar';
  if (/จ่าย\s*(?:GEM|เจม)/i.test(cleaned)) return 'pay_gem';
  if (/ธรณีสูบ|ส่งการ์ด(?:ใบบนสุด)?จาก\s*Deck\s*(?:ลงนรก|ตกนรก)/i.test(cleaned)) return 'mill';
  if (/เนรเทศ|ส่ง[^,]{0,40}?(?:มิติดำ|มิติมืด)/i.test(cleaned)) return 'banish';
  if (/(?:หงาย|คว่ำ)\s*(?:การ์ด\s*)?LIFE/i.test(cleaned)) return 'flip_life';
  // Unmodeled pre-colon costs (e.g. resting self or returning card to deck as a cost)
  if (/เปลี่ยนการ์ดใบนี้จากสภาพตื่นเป็นสภาพนอน|ส่งการ์ดใบนี้[^,]{0,35}?กลับเข้า(?:ใต้|บน)?\s*Deck/i.test(cleaned)) {
    return 'UNSUPPORTED_COST';
  }
  return null;
}

function detectConditionRequirement(clauseText: string): { required: boolean; expects: string[] } {
  // Exclude pure shuffle instructions, passive DECK_MILLED trigger headers
  // (strictly enforced by checkTimingSemantics -> TIMING_MISSING_MILL_TRIGGER),
  // and trivial continuous on-field phrasing ("ตราบเท่าที่ Avatar ใบนี้อยู่บน Avatar Zone").
  const cleaned = clauseText
    .replace(PASSIVE_MILL_TRIGGER_HEADER_RE, '')
    .replace(/(?:ถ้า|หาก)\s*(?:อัญเชิญ|นำ|ค้น|ก่อสร้าง)\s*(?:ขึ้นมือ\s*)?จาก\s*(?:ใน\s*)?Deck\s*ให้สับ\s*Deck(?:\s*ด้วย)?/gi, '')
    .replace(/ตราบเท่าที่\s*(?:Avatar|Construct|การ์ด)\s*(?:ใบนี้|ตัวนี้)\s*อยู่บน\s*(?:Avatar Zone|Construct Zone|Magic Zone|สนาม)/gi, '')
    .trim();

  const condMatch = /(?:^|[\s,:])((?:ถ้า|หาก|ตราบเท่าที่)[^:]{2,120})/.exec(cleaned);
  const criticalMatch = /เมื่อ(?:เรา|ฝ่ายเรา|อีกฝ่าย|ฝ่ายตรงข้าม|\s)*อยู่ในสถานะ\s*(?:Critical|สาหัส|คริติคอล)/i.exec(cleaned);
  if (!condMatch && !criticalMatch) return { required: false, expects: [] };

  const condText = condMatch ? condMatch[1] : (criticalMatch ? criticalMatch[0] : '');
  const condWithoutQuotes = condText.replace(/"[^"]+"/g, '""');
  const expects: string[] = [];
  if (/Critical|คริติคอล|สาหัส/i.test(condText)) expects.push('critical');
  if (/นรก/.test(condWithoutQuotes)) expects.push('hell');
  if (/LIFE/i.test(condWithoutQuotes)) expects.push('life');
  if (/\{symbol\s+[^}]+\}|Symbol\s+[^\s,:]+|เผ่า/i.test(condWithoutQuotes)) expects.push('symbol');
  if (/สีแดง|สีฟ้า|สีเขียว|สีม่วง|สีเหลือง|ไร้สี/.test(condWithoutQuotes)) expects.push('color');
  if (/"[^"]+"/.test(condText)) expects.push('name');
  return { required: true, expects };
}

function conditionListMatchesHint(
  conditions: AiEffectClause['conditions'],
  continuousEffects: AiEffectClause['continuousEffects'],
  hint: string
): boolean {
  switch (hint) {
    case 'critical':
      return conditions.some(c => c.kind === 'critical') || continuousEffects.some(ce => ce.requiresCritical === true);
    case 'hell':
      return (
        conditions.some(c => c.kind === 'hell_count' || (c.kind === 'zone_count' && c.zone === 'hell')) ||
        continuousEffects.some(ce => Boolean(ce.requiresHellCount || ce.perHellNamedUniquePower))
      );
    case 'life':
      return (
        conditions.some(c => c.kind === 'face_up_life' || (c.kind === 'zone_count' && c.zone === 'lifeDeck')) ||
        continuousEffects.some(ce => ce.requiresOpponentFaceDownLife === true || ce.perFaceUpLifePower !== undefined)
      );
    case 'symbol':
      return (
        conditions.some(c => c.kind === 'avatar_symbol') ||
        continuousEffects.some(
          ce => ce.requiresUniqueSymbolsMinAvatars !== undefined || Boolean(ce.targetSymbol) || Boolean(ce.targetSymbols?.length)
        )
      );
    case 'color':
      return (
        conditions.some(c => c.kind === 'avatar_color') ||
        continuousEffects.some(ce => ce.requiresDistinctColorsOnField !== undefined || Boolean(ce.targetColor))
      );
    case 'name':
      return (
        conditions.some(
          c => c.kind === 'avatar_name' || c.kind === 'construct_name' || (c.kind === 'hell_count' && Boolean(c.nameIncludes))
        ) ||
        continuousEffects.some(
          ce =>
            Boolean(ce.requiresAllyNamed) ||
            Boolean(ce.requiresLandNamed) ||
            Boolean(ce.overridePowerIfHostNamed) ||
            Boolean(ce.targetNameIncludes) ||
            Boolean(ce.targetTextIncludes) ||
            Boolean(ce.perHellNamedUniquePower?.nameIncludes)
        )
      );
    default:
      return true;
  }
}

function checkTimingSemantics(clause: AstClauseLike, clauseText: string, beforeColon: string): string[] {
  const issues: string[] = [];
  const header = beforeColon || clauseText.slice(0, 80);
  const timing = clause.timing;

  if (/^จุติ(?:\s|$|:)/.test(clauseText)) {
    if (timing?.event !== 'AVATAR_SUMMONED' && timing?.event !== 'EXACT_COST') {
      issues.push('TIMING_MISSING_JUTI');
    }
  }
  if (/^คำสั่งเสีย(?:\s|$|:)/.test(clauseText)) {
    if (
      timing?.event !== 'AVATAR_DESTROYED' &&
      timing?.event !== 'AVATAR_DESTROYED_IN_BATTLE' &&
      timing?.event !== 'CONSTRUCT_DESTROYED'
    ) {
      issues.push('TIMING_MISSING_LAST_WORD');
    }
  }
  if (/เมื่อ[^:]{0,60}?ถูกทำลาย/.test(header)) {
    if (
      timing?.event !== 'AVATAR_DESTROYED' &&
      timing?.event !== 'AVATAR_WOULD_BE_DESTROYED' &&
      timing?.event !== 'AVATAR_DESTROYED_IN_BATTLE' &&
      timing?.event !== 'CONSTRUCT_DESTROYED' &&
      timing?.event !== 'CONSTRUCT_WOULD_BE_DESTROYED'
    ) {
      issues.push('TIMING_MISSING_DESTROY_TRIGGER');
    }
  }
  if (/เมื่อ[^:]{0,60}?(?:ประกาศโจมตี|(?<!เป้าหมายการ)โจมตี)/.test(header) && !/เป็นเป้าหมายการโจมตี/.test(header)) {
    if (timing?.event !== 'ATTACK_DECLARED' && timing?.event !== 'BATTLE_STARTED' && timing?.event !== 'AVATAR_TARGETED') {
      issues.push('TIMING_MISSING_ATTACK_TRIGGER');
    }
  }
  if (/เมื่อ[^:]{0,60}?(?<!ถูก)ทำลาย[^:]{0,40}?จากการต่อสู้/.test(header)) {
    if (
      timing?.event !== 'ON_KILL_AVATAR' &&
      timing?.event !== 'AVATAR_DESTROYED_IN_BATTLE' &&
      timing?.event !== 'BATTLE_ENDED'
    ) {
      issues.push('TIMING_MISSING_ON_KILL_TRIGGER');
    }
  } else if (/เมื่อ[^:]{0,60}?จบการต่อสู้/.test(header)) {
    if (timing?.event !== 'BATTLE_ENDED') {
      issues.push('TIMING_MISSING_BATTLE_END_TRIGGER');
    }
  } else if (/เมื่อ[^:]{0,60}?(?<!จากการ)ต่อสู้/.test(header)) {
    if (timing?.event !== 'BATTLE_STARTED' && timing?.event !== 'ATTACK_DECLARED') {
      issues.push('TIMING_MISSING_BATTLE_TRIGGER');
    }
  }
  PASSIVE_MILL_TRIGGER_HEADER_RE.lastIndex = 0;
  if (PASSIVE_MILL_TRIGGER_HEADER_RE.test(header)) {
    if (timing?.event !== 'DECK_MILLED') {
      issues.push('TIMING_MISSING_MILL_TRIGGER');
    }
  }
  if (/เมื่อ[^:]{0,60}?ถูกอัญเชิญ/.test(header)) {
    if (timing?.event !== 'AVATAR_SUMMONED' && timing?.event !== 'EXACT_COST' && timing?.event !== 'DUO_ENTERED') {
      issues.push('TIMING_MISSING_SUMMON_TRIGGER');
    }
  }
  if (/(?:^|\s)เทิร์นละครั้ง(?:\s|$|:)/.test(header)) {
    if (timing?.frequency !== 'ONCE_PER_TURN') {
      issues.push('TIMING_MISSING_ONCE_PER_TURN');
    }
  }
  if (/(?:^|\s)สั่งใช้(?:\s|$|:)/.test(header)) {
    if (timing?.mode !== 'ACTIVATED') {
      issues.push('TIMING_MISSING_ACTIVATED');
    }
  }
  if (/^ต่อเนื่อง(?:\s|$|:)/.test(clauseText)) {
    if (timing?.mode !== 'CONTINUOUS') {
      issues.push('TIMING_MISSING_CONTINUOUS');
    }
  }

  // Phase restriction in header (exclude "จนถึง Draw Phase ถัดไป" which is a duration)
  const phaseHeader =
    beforeColon ||
    (/^(?:(?:เทิร์นละครั้ง|อัตโนมัติ|สั่งใช้|ต่อเนื่อง)\s*)*ใน(?:ช่วง)?\s*(?:Draw|Main|Battle|End)\s*Phase/i.exec(clauseText)?.[0] ?? '');
  const phaseMatch = /ใน(?:ช่วง)?\s*(Draw|Main|Battle|End)\s*Phase/i.exec(phaseHeader);
  if (phaseMatch && !/จนถึง\s*Draw\s*Phase/i.test(phaseHeader)) {
    const expectedPhase = phaseMatch[1].toUpperCase() as 'DRAW' | 'MAIN' | 'BATTLE' | 'END';
    if (timing?.phase !== expectedPhase) {
      issues.push(`TIMING_PHASE_MISMATCH:${expectedPhase}`);
    }
  }

  return issues;
}

function checkDurationSemantics(allEffects: AnyAstEffect[], effectBody: string): string[] {
  const issues: string[] = [];

  // Unmodeled multi-turn opponent duration: cannot be silently downgraded to END_OF_TURN
  if (/จนจบเทิร์นถัดไปของฝ่ายตรงข้าม|จนจบเทิร์นของฝ่ายตรงข้าม/.test(effectBody)) {
    issues.push('UNSUPPORTED_DURATION_OPPONENT_TURN');
    return issues;
  }

  const durationEffects = allEffects.filter(
    (e): e is Extract<AnyAstEffect, { duration: 'END_OF_BATTLE' | 'END_OF_TURN' | 'NEXT_DRAW_PHASE' | 'PERMANENT' }> =>
      'duration' in e && typeof e.duration === 'string'
  );
  if (durationEffects.length === 0) return issues;

  const hasNextDraw = /จนถึง\s*Draw\s*Phase\s*ถัดไป/i.test(effectBody);
  const hasEndOfBattle = /จนจบการต่อสู้|จนจบการโจมตี/.test(effectBody);
  const hasEndOfTurn = /จนจบเทิร์น/.test(effectBody);
  const hasPermanent = /ถาวร/.test(effectBody);

  const explicitCount = Number(hasNextDraw) + Number(hasEndOfBattle) + Number(hasEndOfTurn) + Number(hasPermanent);
  if (explicitCount === 0) return issues;

  if (hasNextDraw && !durationEffects.some(e => e.duration === 'NEXT_DRAW_PHASE')) {
    issues.push('DURATION_MISMATCH:NEXT_DRAW_PHASE');
  }
  if (hasEndOfBattle && !durationEffects.some(e => e.duration === 'END_OF_BATTLE')) {
    issues.push('DURATION_MISMATCH:END_OF_BATTLE');
  }
  if (hasEndOfTurn && !durationEffects.some(e => e.duration === 'END_OF_TURN')) {
    issues.push('DURATION_MISMATCH:END_OF_TURN');
  }
  if (hasPermanent && !durationEffects.some(e => e.duration === 'PERMANENT')) {
    issues.push('DURATION_MISMATCH:PERMANENT');
  }
  // When only one explicit duration exists in the clause, every duration-bearing effect must respect it.
  if (explicitCount === 1) {
    const requiredDuration = hasNextDraw
      ? 'NEXT_DRAW_PHASE'
      : hasEndOfBattle
        ? 'END_OF_BATTLE'
        : hasEndOfTurn
          ? 'END_OF_TURN'
          : 'PERMANENT';
    if (durationEffects.some(e => e.duration !== requiredDuration)) {
      issues.push(`DURATION_MISMATCH_ALL:${requiredDuration}`);
    }
  }

  return issues;
}

function collectSelectors(clause: AstClauseLike, allEffects: AnyAstEffect[]): Array<NonNullable<AiEffectClause['selector']>> {
  const selectors: Array<NonNullable<AiEffectClause['selector']>> = [];
  if (clause.selector) selectors.push(clause.selector);
  if (clause.cost && 'selector' in clause.cost && clause.cost.selector) {
    selectors.push(clause.cost.selector);
  }
  for (const effect of allEffects) {
    if (effect.kind === 'scout_cards' && effect.selectionSelector) {
      selectors.push(effect.selectionSelector);
    }
  }
  for (const effect of clause.effects) {
    if (effect.kind === 'modal_choice') {
      for (const branch of effect.options) {
        for (const optClause of branch) {
          if (optClause.selector) selectors.push(optClause.selector);
          if (optClause.cost && 'selector' in optClause.cost && optClause.cost.selector) {
            selectors.push(optClause.cost.selector);
          }
        }
      }
    }
  }
  return selectors;
}

function checkTargetRestrictionSemantics(clause: AstClauseLike, allEffects: AnyAstEffect[], clauseText: string): string[] {
  const issues: string[] = [];

  // Layer 3 / Target exclusion: non-{only} and explicit "ยกเว้น" filters cannot be represented in AST v1,
  // except attacker-exclusion rest toggle explicitly modeled by `set_avatar_rest(all_avatars_except_attacker)`.
  if (/(?:ยกเว้น|ที่ไม่ใช่)\s*(?:การ์ด\s*)?\{only\}/i.test(clauseText)) {
    issues.push('UNSUPPORTED_TARGET_EXCLUSION_ONLY_ONE');
  } else if (/ยกเว้น\s*(?:การ์ด\s*)?(?:"[^"]+"|Avatar|Construct|Magic)/i.test(clauseText)) {
    const modelsAttackerExclusion =
      /ยกเว้น\s*Avatar\s*(?:ใบที่|ตัวที่)?(?:สั่ง)?โจมตี/i.test(clauseText) &&
      allEffects.some(e => e.kind === 'set_avatar_rest' && e.target === 'all_avatars_except_attacker');
    if (!modelsAttackerExclusion) {
      issues.push('UNSUPPORTED_TARGET_EXCLUSION');
    }
  }

  // Strip condition prefix ("ถ้า/หาก ... : ") and duration suffix ("จนจบเทิร์น...ของฝ่ายตรงข้าม")
  // so condition/duration nouns don't trigger false target-restriction checks.
  const targetText = clauseText
    .replace(/^(?:ถ้า|หาก|ตราบเท่าที่)[^:]{1,120}:/g, '')
    .replace(/(?:ถ้า|หาก)[^:,]{1,80}?ให้(?=\s)/g, '')
    .replace(/จนจบเทิร์น(?:ถัดไป)?ของฝ่ายตรงข้าม/g, '')
    .replace(PASSIVE_MILL_TRIGGER_HEADER_RE, '')
    .replace(/เมื่อ[^:,]{0,80}?(?:ถูกทำลาย|โจมตี|ต่อสู้|ถูกอัญเชิญ)/g, '');

  const selectors = collectSelectors(clause, allEffects);
  const continuousEffects = clause.continuousEffects;
  const isSelfOnlyContinuous =
    continuousEffects.length > 0 &&
    allEffects.length === 0 &&
    continuousEffects.every(ce => ce.targetSelf === true);

  // 1. Owner / Controller restriction (opponent)
  const targetsOpponent = /(?:Avatar|Construct|Magic|Land|การ์ด|บนสนาม|ในนรก)[^:,]{0,25}?(?:ของ)?(?:ฝ่ายตรงข้าม|อีกฝ่าย|ฝ่ายศัตรู)/i.test(targetText);
  if (targetsOpponent) {
    const hasOpponentRef =
      selectors.some(s => s.controller === 'opponent') ||
      allEffects.some(
        e =>
          ('target' in e && e.target === 'all_opponent_avatars') ||
          ('player' in e && e.player === 'opponent') ||
          (e.kind === 'return_to_deck' && (e.target === 'random_opponent_hand' || e.target === 'opponent_hand_reveal'))
      ) ||
      continuousEffects.some(ce => ce.targetController === 'OPPONENT');
    if (!hasOpponentRef) {
      issues.push('TARGET_MISSING_OPPONENT_OWNER');
    }
  }

  // 2. Cost cap / floor restriction
  const costAtMostMatch =
    /(?:Cost|ค่าร่าย)\s*(?:ไม่เกิน\s*(\d+)|(\d+)\s*(?:หรือต่ำกว่า|หรือน้อยกว่า|ลงมา))|ไม่เกิน\s*(?:Cost|ค่าร่าย)\s*(\d+)/i.exec(targetText);
  if (costAtMostMatch) {
    const expected = Number(costAtMostMatch[1] ?? costAtMostMatch[2] ?? costAtMostMatch[3]);
    const matched =
      selectors.some(s => s.cost?.comparison === 'at_most' && s.cost.value === expected) ||
      allEffects.some(e => 'costAtMost' in e && e.costAtMost === expected);
    if (!matched) {
      issues.push(`TARGET_MISSING_COST_AT_MOST:${expected}`);
    }
  }
  const costAtLeastMatch =
    /(?:Cost|ค่าร่าย)\s*(?:ตั้งแต่\s*(\d+)\s*ขึ้นไป|(\d+)\s*(?:หรือมากกว่า|ขึ้นไป))/i.exec(targetText);
  if (costAtLeastMatch) {
    const expected = Number(costAtLeastMatch[1] ?? costAtLeastMatch[2]);
    const matched =
      selectors.some(s => s.cost?.comparison === 'at_least' && s.cost.value === expected) ||
      allEffects.some(e => 'costAtLeast' in e && e.costAtLeast === expected);
    if (!matched) {
      issues.push(`TARGET_MISSING_COST_AT_LEAST:${expected}`);
    }
  }

  // 3. Power cap / floor restriction (ignore POWER +N / POWER -N)
  const powerAtMostMatch =
    /POWER\s*(?:ไม่เกิน\s*(\d+)|(\d+)\s*(?:หรือต่ำกว่า|หรือน้อยกว่า|ลงมา))/i.exec(targetText);
  if (powerAtMostMatch) {
    const expected = Number(powerAtMostMatch[1] ?? powerAtMostMatch[2]);
    const matched =
      selectors.some(s => s.power?.comparison === 'at_most' && s.power.value === expected) ||
      allEffects.some(
        e =>
          ('powerAtMost' in e && e.powerAtMost === expected) ||
          (e.kind === 'grant_destruction_shield' && e.attackerPowerLessThan !== undefined)
      );
    if (!matched) {
      issues.push(`TARGET_MISSING_POWER_AT_MOST:${expected}`);
    }
  }
  const powerAtLeastMatch =
    /POWER\s*(?:ตั้งแต่\s*(\d+)\s*ขึ้นไป|(\d+)\s*(?:หรือมากกว่า|ขึ้นไป))/i.exec(targetText);
  if (powerAtLeastMatch) {
    const expected = Number(powerAtLeastMatch[1] ?? powerAtLeastMatch[2]);
    const matched = selectors.some(s => s.power?.comparison === 'at_least' && s.power.value === expected);
    if (!matched) {
      issues.push(`TARGET_MISSING_POWER_AT_LEAST:${expected}`);
    }
  }

  // 4. Symbol / Tribe filter (skip when symbol is being modified rather than filtered, and exempt layer-1 self-only aura)
  const symbolTargetText = targetText.replace(/(?:เปลี่ยน|เพิ่ม|สูญเสีย|ลบ)\s*Symbol[^:,]{0,30}/gi, '');
  const hasSymbolFilter = /\{symbol\s+[^}]+\}|(?:ที่เป็น|มี)\s*Symbol\s+[^\s,:]+|(?:Avatar|Construct|การ์ด)\s*(?:Symbol\s+[^\s,:]+|เผ่า[^\s,:]+)/i.test(
    symbolTargetText
  );
  if (hasSymbolFilter && !isSelfOnlyContinuous) {
    const matched =
      selectors.some(s => Boolean(s.symbol)) ||
      allEffects.some(e => 'symbol' in e && typeof e.symbol === 'string' && e.symbol.length > 0) ||
      continuousEffects.some(
        ce =>
          Boolean(ce.targetSymbol) ||
          Boolean(ce.targetSymbols && ce.targetSymbols.length > 0) ||
          Boolean(ce.perSymbolCountPower) ||
          ce.requiresUniqueSymbolsMinAvatars !== undefined
      );
    if (!matched) {
      issues.push('TARGET_MISSING_SYMBOL_FILTER');
    }
  }

  // 5. Color filter
  const hasColorFilter = /(?:Avatar|Construct|Magic|การ์ด)[^:,]{0,30}?(?:สีแดง|สีฟ้า|สีเขียว|สีม่วง|สีเหลือง|ไร้สี)/i.test(targetText);
  if (hasColorFilter && !isSelfOnlyContinuous) {
    const matched =
      selectors.some(s => Boolean(s.color)) ||
      allEffects.some(e => 'color' in e && typeof e.color === 'string' && e.color.length > 0) ||
      continuousEffects.some(ce => Boolean(ce.targetColor) || ce.requiresDistinctColorsOnField !== undefined);
    if (!matched) {
      issues.push('TARGET_MISSING_COLOR_FILTER');
    }
  }

  // 6. Quoted card-name target filter (exclude change_name / create_token / Hospital self-restriction quote)
  const hasHospitalRestrictEffect = allEffects.some(
    e => e.kind === 'recover_from_hell' && e.hospitalRestrict === true
  );
  let nameTargetText = targetText
    .replace(/(?:เปลี่ยนชื่อ(?:เป็น)?|ถือว่ามีชื่อ)\s*"[^"]+"/g, '')
    .replace(/(?:Token|โทเคน)\s*"[^"]+"/gi, '');
  if (hasHospitalRestrictEffect) {
    nameTargetText = nameTargetText.replace(/จากความสามารถ\s*"[^"]+"/g, '');
  }
  if (/"[^"]+"/.test(nameTargetText) && !isSelfOnlyContinuous) {
    const matched =
      selectors.some(s => Boolean(s.name) || Boolean(s.alternateNames && s.alternateNames.length > 0)) ||
      clause.conditions.some(c => c.kind === 'avatar_name' || c.kind === 'construct_name') ||
      allEffects.some(
        e =>
          ('name' in e && Boolean(e.name)) ||
          ('alternateNames' in e && Array.isArray(e.alternateNames) && e.alternateNames.length > 0) ||
          (e.kind === 'equip_modification' && Boolean(e.textBoxIncludes)) ||
          (e.kind === 'summon_from_hell' && Boolean(e.textBoxIncludes))
      ) ||
      continuousEffects.some(
        ce =>
          Boolean(ce.targetNameIncludes) ||
          Boolean(ce.requiresAllyNamed) ||
          Boolean(ce.requiresLandNamed) ||
          Boolean(ce.targetTextIncludes) ||
          Boolean(ce.overridePowerIfHostNamed) ||
          Boolean(ce.perHellNamedUniquePower?.nameIncludes)
      );
    if (!matched) {
      issues.push('TARGET_MISSING_NAME_FILTER');
    }
  }

  // 7. Zone restriction (paired with card-type/action verb so flavor text is never falsely flagged)
  const targetsHell =
    /(?:เลือก|นำ|อัญเชิญ|เนรเทศ|คืน|ส่ง)[^:,]{0,45}?(?:Avatar|Construct|Magic|การ์ด)[^:,]{0,30}?(?:ในนรก|จาก(?:\s*ใน)?\s*นรก)/i.test(
      targetText
    );
  if (targetsHell) {
    const matched =
      selectors.some(s => s.zones.includes('ในนรก')) ||
      allEffects.some(
        e =>
          e.kind === 'recover_from_hell' ||
          e.kind === 'summon_from_hell' ||
          e.kind === 'banish_from_hell' ||
          e.kind === 'search_deck_or_hell_to_hand'
      );
    if (!matched) {
      issues.push('TARGET_MISSING_HELL_ZONE');
    }
  }

  return issues;
}

function checkUnsupportedSemantics(clauseText: string): string[] {
  const issues: string[] = [];
  // Semantics explicitly outside the AST schema that must be surfaced in `unresolved`, never silently dropped.
  if (/ทอยเหรียญ/.test(clauseText)) {
    issues.push('UNSUPPORTED_COIN_FLIP');
  }
  if (/ชื่อแตกต่างกันกี่ใบก็ได้|ชื่อไม่ซ้ำกัน/.test(clauseText)) {
    issues.push('UNSUPPORTED_DISTINCT_NAMES_FILTER');
  }
  return issues;
}

function checkEffectSequence(clause: AstClauseLike, detectedActions: DetectedAction[], effectBody: string): string[] {
  if (detectedActions.length < 2 || clause.effects.length < 2) return [];
  // Only enforce strict order when an explicit sequential connector links actions in the body.
  if (!/(?:จากนั้น|หลังจากนั้น|แล้ว|และ)/.test(effectBody)) return [];

  // Exclude modal_choice / conditional wrappers from flat sequence comparison.
  const clauseEffects: AnyAstEffect[] = clause.effects;
  if (clauseEffects.some(e => e.kind === 'modal_choice' || e.kind === 'if_condition' || e.kind === 'roll_dice' || e.kind === 'guess_top_deck')) {
    return [];
  }

  const matchedPositions: Array<{ category: SemanticActionCategory; textPos: number; astIndex: number }> = [];
  for (const action of detectedActions) {
    const astIndex = clause.effects.findIndex(effect => effectMatchesActionCategory(effect, action.category));
    if (astIndex !== -1) {
      matchedPositions.push({ category: action.category, textPos: action.pos, astIndex });
    }
  }

  for (let i = 0; i < matchedPositions.length; i += 1) {
    for (let j = i + 1; j < matchedPositions.length; j += 1) {
      const earlier = matchedPositions[i];
      const later = matchedPositions[j];
      if (earlier.textPos < later.textPos && earlier.astIndex > later.astIndex) {
        return [`EFFECT_SEQUENCE_REVERSED:${earlier.category}->${later.category}`];
      }
    }
  }
  return [];
}

function checkSingleClauseSemantics(clause: AstClauseLike): string[] {
  const issues: string[] = [];
  const clauseText = normalizeInlineText(clause.sourceText);
  if (!clauseText) return issues;

  const { beforeColon, afterColon, hasColon } = splitClauseAtColon(clauseText);
  const effectBody = hasColon ? afterColon : clauseText;
  const allEffects = flattenClauseEffects(clause);

  // Layer 2.1 — Actions (including multi-effect / chained actions)
  const detectedActions = detectRequiredActions(effectBody);
  for (const action of detectedActions) {
    if (!clauseSatisfiesActionCategory(clause, allEffects, action.category)) {
      issues.push(`MISSING_ACTION:${action.category}`);
    }
  }

  // Layer 2.2 — Costs (Rulebook v3.2 text before `:`)
  if (hasColon) {
    const requiredCost = detectRequiredCost(beforeColon);
    if (requiredCost === 'UNSUPPORTED_COST') {
      issues.push('UNSUPPORTED_PRE_COLON_COST');
    } else if (requiredCost !== null) {
      if (!clause.cost || clause.cost.kind !== requiredCost) {
        issues.push(`MISSING_OR_MISMATCHED_COST:${requiredCost}`);
      }
    }
  }

  // Layer 2.3 — Conditions (`ถ้า...`, `หาก...`, `ตราบเท่าที่...`)
  const condReq = detectConditionRequirement(clauseText);
  if (condReq.required) {
    const allConditions = collectAllConditions(clause);
    const hasCondition =
      allConditions.length > 0 ||
      clause.continuousEffects.some(
        ce =>
          Boolean(ce.requiresAllyNamed) ||
          ce.requiresCritical === true ||
          Boolean(ce.requiresLandNamed) ||
          ce.requiresOpponentFaceDownLife === true ||
          ce.requiresDistinctColorsOnField !== undefined ||
          ce.requiresUniqueSymbolsMinAvatars !== undefined ||
          Boolean(ce.requiresHellCount) ||
          Boolean(ce.overridePowerIfHostNamed) ||
          ce.onlyDuringTurn !== undefined ||
          ce.onlyDuringOwnBattlePhase === true
      ) ||
      allEffects.some(e => e.kind === 'equip_modification' && e.countsAsModificationMagic === true);
    if (!hasCondition) {
      issues.push('MISSING_CONDITION');
    } else {
      for (const hint of condReq.expects) {
        if (!conditionListMatchesHint(allConditions, clause.continuousEffects, hint)) {
          issues.push(`CONDITION_MISMATCH:${hint}`);
        }
      }
    }
  }

  // Layer 2.4 — Target Restrictions (owner, zone, cost, power, symbol, color, name, non-{only})
  issues.push(...checkTargetRestrictionSemantics(clause, allEffects, clauseText));

  // Layer 2.5 — Timing / Triggers
  issues.push(...checkTimingSemantics(clause, clauseText, beforeColon));

  // Layer 2.6 — Duration
  issues.push(...checkDurationSemantics(allEffects, effectBody));

  // Layer 2.7 — Effect Sequence & Dependencies
  issues.push(...checkEffectSequence(clause, detectedActions, effectBody));

  // Layer 3 — Unsupported / unrepresentable semantics never silently dropped
  issues.push(...checkUnsupportedSemantics(clauseText));

  // Recursively validate modal_choice branches & unique option count
  for (const effect of clause.effects as AnyAstEffect[]) {
    if (effect.kind === 'modal_choice') {
      const uniqueOptionIds = new Set<string>();
      const optRe = /(?:^|\s)(\d+)\)/g;
      let optMatch: RegExpExecArray | null;
      while ((optMatch = optRe.exec(clauseText)) !== null) {
        uniqueOptionIds.add(optMatch[1]);
      }
      if (uniqueOptionIds.size > 0 && effect.options.length < uniqueOptionIds.size) {
        issues.push(`MISSING_MODAL_OPTION:${effect.options.length}/${uniqueOptionIds.size}`);
      }
      for (const branch of effect.options) {
        for (const optClause of branch) {
          issues.push(...checkSingleClauseSemantics(optClause));
        }
      }
    }
  }

  return issues;
}

/**
 * Runs the independent 3-Layer Semantic Completeness Gate against a candidate
 * AST and its printed card text:
 * - Layer 1 (Clause Coverage): every functional clause (minus `(...)` reminder
 *   text) must be covered by the AST's grounded clauses.
 * - Layer 2 (Semantic Coverage): actions, pre-colon costs, conditions, target
 *   restrictions, timing/triggers, durations, and sequence/dependencies must
 *   not be silently omitted or altered.
 * - Layer 3 (Unresolved Coverage): unsupported or ambiguous semantics must be
 *   surfaced via `unresolved` / `unsupportedReasons`, never silently dropped.
 */
export function checkSemanticCompleteness(ast: AiEffectAst, cardText: string): { complete: boolean; issues: string[] } {
  const issues: string[] = [];

  // Layer 1: Clause coverage (after stripping parenthetical reminder text)
  const functionalClauses = extractFunctionalClauses(cardText);
  const coveredSpans: string[] = [];
  for (const clause of ast.clauses) {
    coveredSpans.push(normalizeInlineText(clause.sourceText));
    for (const effect of clause.effects) {
      if (effect.kind === 'modal_choice') {
        for (const branch of effect.options) {
          for (const optClause of branch) {
            coveredSpans.push(normalizeInlineText(optClause.sourceText));
          }
        }
      }
    }
  }
  for (const fc of functionalClauses) {
    if (hasMeaningfulUncoveredText(fc, coveredSpans)) {
      issues.push('UNCOVERED_CLAUSE');
      break;
    }
  }

  // Layer 2.7 (Cross-clause order): emitted clauses must preserve card text order
  const normalizedCard = normalizeInlineText(cardText);
  let lastClausePos = -1;
  for (const clause of ast.clauses) {
    const clauseInline = normalizeInlineText(clause.sourceText);
    if (!clauseInline) continue;
    const pos = normalizedCard.indexOf(clauseInline, Math.max(0, lastClausePos));
    if (pos === -1) {
      const earlierPos = normalizedCard.indexOf(clauseInline);
      if (earlierPos !== -1 && earlierPos < lastClausePos) {
        issues.push('CLAUSE_SEQUENCE_REVERSED');
      }
    } else {
      lastClausePos = pos;
    }
  }

  // Layer 2 & Layer 3 per clause
  for (const clause of ast.clauses) {
    issues.push(...checkSingleClauseSemantics(clause));
  }

  return { complete: issues.length === 0, issues };
}

/**
 * Deterministic post-Zod validation. Every failure is fail-closed: a partial,
 * ungrounded, or semantically incomplete compile must never be presented as a
 * fully supported candidate.
 */
export function validateCompiledAst(raw: unknown, cardText: string, printId: string): AstValidationResult {
  const parsed = aiEffectAstSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'INVALID_SCHEMA' };
  const ast = parsed.data;
  if (ast.printId !== printId) return { ok: false, reason: 'PRINT_ID_MISMATCH' };
  const source = normalizeCardText(cardText);
  if (!source) return { ok: false, reason: 'EMPTY_CARD_TEXT' };
  if (ast.clauses.length === 0) return { ok: false, reason: 'EMPTY_COMPILE' };
  for (const clause of ast.clauses) {
    // Grounding: a clause may only quote text printed on the card. This keeps
    // hallucinated (or injection-driven) clauses out of the compile result.
    if (!source.includes(normalizeCardText(clause.sourceText))) return { ok: false, reason: 'UNGROUNDED_CLAUSE' };
    // A clause that translates to nothing and admits nothing is silent garbage.
    if (clause.effects.length === 0 && clause.continuousEffects.length === 0 && clause.unresolved.length === 0) {
      return { ok: false, reason: 'EMPTY_CLAUSE' };
    }
    for (const effect of clause.effects) {
      if (effect.kind === 'modal_choice') {
        for (const branch of effect.options) {
          for (const optClause of branch) {
            if (!source.includes(normalizeCardText(optClause.sourceText))) return { ok: false, reason: 'UNGROUNDED_CLAUSE' };
            if (optClause.effects.length === 0 && optClause.continuousEffects.length === 0 && optClause.unresolved.length === 0) {
              return { ok: false, reason: 'EMPTY_CLAUSE' };
            }
          }
        }
      }
    }
    // Rule Book 3.2 pp.15-16: layer 1 is a direct effect on the source Avatar
    // itself or an attached Modification Magic on its host Avatar; everything
    // else is an indirect layer-2 aura. Never silently fixed.
    for (const effect of clause.continuousEffects) {
      const directLayer1 = effect.targetSelf === true || effect.onlyAttachedHost === true;
      if (directLayer1 && effect.layer !== 1) return { ok: false, reason: 'LAYER_MISMATCH' };
      if (!directLayer1 && effect.layer !== 2) return { ok: false, reason: 'LAYER_MISMATCH' };
    }
  }
  const unsupportedReasons = ast.unsupportedReasons.map(r => r.trim()).filter(r => r.length > 0);
  const hasUnresolved = ast.clauses.some(clause =>
    clause.unresolved.some(item => item.trim().length > 0) ||
    clause.effects.some(effect =>
      effect.kind === 'modal_choice' &&
      effect.options.some(branch => branch.some(optClause => optClause.unresolved.some(item => item.trim().length > 0)))
    )
  );
  const claimsFullySupported = !hasUnresolved && unsupportedReasons.length === 0;

  // Phase 11.1 — Independent 3-Layer Semantic Completeness Gate:
  // Never trust AI self-reported completeness (`unresolved: []`, `unsupportedReasons: []`).
  // Whenever completeness cannot be independently established, fail closed with
  // `INCOMPLETE_TRANSLATION` so `fullySupported` is never `true` and callers never execute it.
  if (claimsFullySupported) {
    const completeness = checkSemanticCompleteness(ast, cardText);
    if (!completeness.complete) {
      return { ok: false, reason: 'INCOMPLETE_TRANSLATION' };
    }
  }

  const fullySupported = claimsFullySupported;
  return {
    ok: true,
    ast: {
      printId,
      schemaVersion: AI_EFFECT_AST_SCHEMA_VERSION,
      ruleVersion: RULEBOOK_VERSION,
      status: fullySupported ? 'COMPILE_CANDIDATE' : 'NEEDS_MANUAL',
      fullySupported,
      clauses: ast.clauses,
      unsupportedReasons
    }
  };
}
