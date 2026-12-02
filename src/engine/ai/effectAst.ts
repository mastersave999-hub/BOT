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
  'AVATAR_DESTROYED_IN_BATTLE',
  'ATTACK_DECLARED',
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
  z.object({ kind: z.literal('draw_self'), count: z.number().int().min(0).max(20) }),
  z.object({ kind: z.literal('draw_cards'), player: z.enum(['self', 'opponent']), count: z.number().int().min(0).max(20) }),
  z.object({
    kind: z.literal('modify_power'),
    amount: z.number().int().min(-999).max(999),
    target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']),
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
    cardType: z.enum(['Avatar', 'Construct', 'Magic', 'ANY']).optional(),
    magicSubtype: z.enum(['Normal', 'Modification', 'React', 'Land']).optional(),
    name: nameReferenceSchema.optional(),
    alternateNames: z.array(nameReferenceSchema).max(4).optional(),
    costAtMost: z.number().int().min(0).max(99).optional(),
    costAtLeast: z.number().int().min(0).max(99).optional(),
    count: z.number().int().min(1).max(10),
    destination: z.enum(['hand', 'deck_top', 'deck_bottom', 'banish'])
  }),
  z.object({
    kind: z.literal('banish_from_hell'),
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
    name: nameReferenceSchema.optional(),
    symbol: z.string().min(1).max(60).optional(),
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
  z.object({ kind: z.enum(['destroy_avatar', 'bounce_avatar', 'banish_avatar']), target: z.enum(['selected_avatar', 'event_subject', 'all_opponent_avatars', 'all_own_avatars', 'all_avatars']) }),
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
    target: z.literal('selected_card'),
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
    target: z.enum(['selected_avatar', 'source_avatar', 'all_opponent_avatars', 'all_own_avatars']),
    rested: z.boolean()
  }),
  z.object({
    kind: z.literal('blank_avatar_abilities'),
    target: z.enum(['selected_avatar', 'all_field'])
  }),
  z.object({ kind: z.literal('cancel_pending_magic') }),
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
    target: z.enum(['selected_avatar', 'source_avatar']).optional(),
    attackerPowerLessThan: z.number().int().min(0).max(999).optional(),
    sourceCardType: z.literal('Magic').optional()
  }),
  z.object({
    kind: z.literal('grant_control_change_immunity'),
    target: z.enum(['selected_avatar', 'source_avatar']).optional()
  }),
  z.object({
    kind: z.literal('declare_alternative_win'),
    winner: z.enum(['self', 'opponent']).default('self'),
    reason: z.string().min(1).max(200)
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
  symbolMod: z.string().min(1).max(60).optional(),
  targetCardType: z.enum(['Avatar', 'Construct', 'Life']).optional(),
  targetController: z.enum(['SOURCE_CONTROLLER', 'OPPONENT', 'ANY']).optional(),
  targetSymbol: z.string().min(1).max(60).optional(),
  targetSymbols: z.array(z.string().min(1).max(60)).max(8).optional(),
  targetNameIncludes: z.string().min(1).max(120).optional(),
  targetSelf: z.boolean().optional(),
  grantKeyword: z.string().min(1).max(40).optional(),
  symbolAdd: z.string().min(1).max(60).optional(),
  perFaceUpLifePower: z.number().int().min(-99).max(99).optional(),
  perSymbolCountPower: z.object({ symbol: z.string().min(1).max(60), amount: z.number().int().min(-99).max(99) }).optional(),
  requiresAllyNamed: z.string().min(1).max(120).optional()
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

/**
 * Deterministic post-Zod validation. Every failure is fail-closed: a partial or
 * ungrounded compile must never be presented as a fully supported candidate.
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
    // itself; everything else is an indirect layer-2 aura. Never silently fixed.
    for (const effect of clause.continuousEffects) {
      const selfTargeted = effect.targetSelf === true;
      if (selfTargeted && effect.layer !== 1) return { ok: false, reason: 'LAYER_MISMATCH' };
      if (!selfTargeted && effect.layer !== 2) return { ok: false, reason: 'LAYER_MISMATCH' };
    }
  }
  const unsupportedReasons = [...ast.unsupportedReasons];
  const hasUnresolved = ast.clauses.some(clause =>
    clause.unresolved.length > 0 ||
    clause.effects.some(effect =>
      effect.kind === 'modal_choice' &&
      effect.options.some(branch => branch.some(optClause => optClause.unresolved.length > 0))
    )
  );
  const fullySupported = !hasUnresolved && unsupportedReasons.length === 0;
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
