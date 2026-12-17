import { z } from 'zod';

export const CardTypeSchema = z.enum(['Avatar', 'Magic', 'Construct', 'Life', 'Token']);
export type CardType = z.infer<typeof CardTypeSchema>;

export const MagicSubtypeSchema = z.enum(['Normal', 'Modification', 'React', 'Land']);
export type MagicSubtype = z.infer<typeof MagicSubtypeSchema>;

export const CardColorSchema = z.enum(['แดง', 'ฟ้า', 'เขียว', 'ม่วง', 'ไร้สี']);
export type CardColor = z.infer<typeof CardColorSchema>;

export const CardSchema = z.object({
  printId: z.string(),
  name: z.string(),
  type: CardTypeSchema,
  subtype: MagicSubtypeSchema.nullable().optional(),
  soi: z.number().default(1),
  cost: z.number().default(0),
  gem: z.number().default(0),
  gemColor: z.string().nullable().optional(),
  /** Printed dual/multi-color GEM choices (e.g. BT12-073 แดง 1 / ฟ้า 1). */
  gemColors: z.array(z.string()).optional(),
  power: z.number().default(0),
  symbol: z.string().nullable().optional(),
  color: z.string().default('ไร้สี'),
  rarity: z.string().default('C'),
  dropRate: z.string().optional(),
  mainEffect: z.string().default(''),
  /** Explicit metadata for Rule Book 3.2 Rule Text (#), which cannot be cancelled. */
  ruleTextProtected: z.boolean().optional(),
  favorText: z.string().optional(),
  creator: z.string().optional(),
  isOnlyOne: z.boolean().default(false),
  isBias: z.boolean().default(false),
  isCollab: z.boolean().default(false),
  imageUrl: z.string().url()
});

export type Card = z.infer<typeof CardSchema>;

export type EffectDuration = 'END_OF_BATTLE' | 'END_OF_BATTLE_PHASE' | 'END_OF_TURN' | 'DRAW_PHASE';

export interface ContinuousPowerEffect {
  layer: 1 | 2;
  powerMod: number;
  symbolMod?: string;
  targetCardType?: 'Avatar' | 'Construct' | 'Life';
  targetController?: 'SOURCE_CONTROLLER' | 'OPPONENT' | 'ANY';
  targetSymbol?: string;
  targetSymbols?: string[];
  targetNameIncludes?: string;
  targetSelf?: boolean;
  /** ต่อเนื่อง "ได้รับ <keyword>": grants a combat keyword while the source stays active. */
  grantKeyword?: string;
  /** ต่อเนื่อง "ได้รับความสามารถ X และ Y": grants multiple combat keywords while active. */
  grantKeywords?: string[];
  /** ต่อเนื่อง "Avatar ... สีX": restricts target to a specific card color. */
  targetColor?: string;
  /** ต่อเนื่อง "Avatar ที่มี \"X\" อยู่ใน Text Box": restricts target by mainEffect text. */
  targetTextIncludes?: string;
  /** ต่อเนื่อง "Avatar Cost N": restricts target to exact printed Cost. */
  targetExactCost?: number;
  /** ต่อเนื่อง "Avatar ที่มี Cost N หรือน้อยกว่า": restricts target to printed Cost <= N. */
  targetMaxCost?: number;
  /** ต่อเนื่อง "Gem N": restricts target to exact printed Gem. */
  targetExactGem?: number;
  /** ต่อเนื่อง "POWER N": restricts target to exact printed base POWER. */
  targetExactBasePower?: number;
  /** ต่อเนื่อง "ในช่วง Battle Phase ฝ่ายเรา": active only during controller's BATTLE phase. */
  onlyDuringOwnBattlePhase?: boolean;
  /** ต่อเนื่อง "ตราบเท่าที่ Avatar Zone เรา มี \"X\" หรือ \"Y\" N ใบ ขึ้นไป": gates aura on matching ally count. */
  requiresMinMatchingAvatars?: { names: string[]; count: number };
  /** ต่อเนื่อง "Avatar เราจะไม่ถูกเปลี่ยนการควบคุม": grants control-change immunity to matched targets. */
  grantControlChangeImmune?: boolean;
  /** ต่อเนื่อง "นับเป็น Avatar {symbol X} ด้วย": adds an additional effective Symbol. */
  symbolAdd?: string;
  /** ต่อเนื่อง "เพิ่ม POWER ตามจำนวน LIFE Card ฝ่ายเรา ที่ถูกหงายอยู่ ใบละ N". */
  perFaceUpLifePower?: number;
  /** Scope of LIFE Cards counted by perFaceUpLifePower (defaults to 'self'). */
  perFaceUpLifeScope?: 'self' | 'opponent' | 'both';
  /** ต่อเนื่อง "เพิ่ม POWER ตามจำนวน Avatar {symbol X} บน Avatar Zone ใบละ N". */
  perSymbolCountPower?: { symbol: string; amount: number; controller?: 'self' | 'opponent' | 'any' };
  /** ต่อเนื่อง "ตราบเท่าที่ Avatar Zone ฝ่ายเรามี \"X\"": aura only while that ally is present. */
  requiresAllyNamed?: string;
  /** ต่อเนื่อง "เพิ่มขึ้นตามจำนวน Avatar \"X\" ในสนามฝ่ายเรา ใบละ N" (รวม Avatar ใน Magic Zone). */
  perFieldNamedCountPower?: { name: string; amount: number };
  /** ต่อเนื่อง "POWER +N ตามจำนวนการ์ดที่สวมใส่อยู่" (BT11-003). */
  perAttachedCountPower?: number;
  /** ต่อเนื่อง "Cost +/-N" (e.g. BT09-075 ห้างโรงเกลือ: Avatar ฝ่ายตรงข้าม Cost -1). */
  costMod?: number;
  /** ต่อเนื่อง "ในเทิร์นเรา" / "ในเทิร์นฝ่ายตรงข้าม": active only during the specified player's turn. */
  onlyDuringTurn?: 'self' | 'opponent';
  /** Layer 1 Modification Magic buff restricted strictly to its attached host Avatar. */
  onlyAttachedHost?: boolean;
  /** ต่อเนื่อง "เมื่อเราอยู่ในสถานะสาหัส": active only while controller is Critical. */
  requiresCritical?: boolean;
  /** ต่อเนื่อง "ถ้าบน Land Magic Zone มี \"X\"": active only while that Land Magic is active. */
  requiresLandNamed?: string;
  /** ต่อเนื่อง "ฝ่ายตรงข้ามมี LIFE Card ที่คว่ำอยู่": active only while an opponent has >= 1 face-down LIFE card. */
  requiresOpponentFaceDownLife?: boolean;
  /** ต่อเนื่อง "บน Avatar Zone ฝ่ายเรามี Avatar N สี ขึ้นไป" (e.g. SD07-019 เมืองลกเอี๋ยง). */
  requiresDistinctColorsOnField?: number;
  /** ต่อเนื่อง "บน Avatar Zone ฝ่ายเรามี Avatar >= N ใบ และไม่มี Avatar ที่มี Symbol เหมือนกัน" (e.g. CC02-049). */
  requiresUniqueSymbolsMinAvatars?: number;
  /** ต่อเนื่อง "ถ้ามี ... ในนรก >= N ใบ": gates aura on Hell card count (with optional unique-name / filter criteria). */
  requiresHellCount?: {
    count: number;
    cardType?: 'Avatar' | 'Magic' | 'Construct';
    symbol?: string;
    nameIncludes?: string;
    uniqueNames?: boolean;
    controller?: 'self' | 'opponent';
  };
  /** ต่อเนื่อง "เพิ่ม POWER ตามจำนวน ... ในนรกเรา ชื่อละ/ใบละ N" (e.g. SD03-005 สุวาน). */
  perHellNamedUniquePower?: {
    nameIncludes?: string;
    symbol?: string;
    cardType?: 'Avatar' | 'Magic' | 'Construct';
    amount: number;
    uniqueNames?: boolean;
  };
  /** Modification Magic conditional host-name POWER override (e.g. BT03-051: +1, or +3 if host is "หุ่นนักรบผู้กล้า"). */
  overridePowerIfHostNamed?: { name: string; powerMod: number };
  /** ต่อเนื่อง "โจมตีไม่ได้ / ไม่สามารถโจมตีได้": marks target Avatar as unable to declare attacks while active. */
  cannotAttack?: boolean;
  /** ต่อเนื่อง "ไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้": grants conditional/continuous attack target immunity. */
  cannotBeAttackTarget?: boolean;
  /** ต่อเนื่อง / replacement: "เมื่อ X จะถูกทำลาย ... สามารถทำลายการ์ดใบนี้แทนได้". */
  replaceDestructionForAllyNamed?: string;
  /** ต่อเนื่อง "การ์ดใบบนสุดของ Deck ฝ่ายตรงข้าม จะถูกหงายหน้า" (e.g. BT10-045 นักข่าวสาว เดย์วัน). */
  revealOpponentTopDeck?: boolean;
  /** Excludes the aura source itself ("ใบอื่นทุกใบ", e.g. BT11-064 on เซอร์นัท). */
  excludeSelf?: boolean;
  /** Exact name whitelist (e.g. เลอติ๊ก / เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา for BT08-010). */
  targetExactNames?: string[];
  /** Delimited word-boundary name whitelist (e.g. "กุ่ย", "ฮอล", "นาย" on CC02-026/BT02-014 ซันนี่). */
  targetDelimitedNames?: string[];
  /** ต่อเนื่อง "ตราบเท่าที่ Avatar Zone ฝ่ายเรามี \"X\" ใบอื่น": requires a DIFFERENT ally on own Avatar Zone. */
  requiresOtherAllyNamed?: string;
  /** ต่อเนื่อง "ถ้าบน Avatar Zone เรามี \"X\"" with delimited word-boundary matching (e.g. BT12-038 กุ่ย พาลาดิน). */
  requiresAllyDelimitedName?: string;
  /** ต่อเนื่อง "จะถือว่ามีชื่อว่า X ด้วย": additional effective names while active on field (BT11-033). */
  additionalNames?: string[];
}

export interface PreventionShield {
  id: string;
  kind: 'DAMAGE' | 'DESTRUCTION' | 'TARGETING';
  /** Destruction protections resolve automatically first, or as a chosen React/activated response. */
  mode?: 'AUTOMATIC' | 'ACTIVATED';
  sourceInstanceId?: string;
  sourceControllerId?: string;
  /** DAMAGE shields prevent this many points per use; omission prevents all damage. */
  amount?: number;
  usesRemaining?: number;
  expiresAt?: EffectDuration;
  /** Player-directed movement bypasses destruction protection unless explicitly allowed. */
  includePlayerActions?: boolean;
  /**
   * Printed condition the destruction must satisfy (e.g. "สว นาโนแมชชีน":
   * not destroyed in battle by an Avatar with POWER less than 10, and not
   * destroyed by Magic-card abilities; or Construct effect-only immunity / combatOnly).
   */
  condition?: { attackerPowerLessThan?: number; sourceCardType?: 'Magic'; effectOnly?: boolean; combatOnly?: boolean; opponentOnly?: boolean };
}

export interface CardInstance {
  instanceId: string;
  card: Card;
  /** Original card definition preserved while a Magic card temporarily transforms into an Avatar (e.g. เครื่องบิน Super Air). */
  originalCardBeforeTransform?: Card;
  ownerId: string;
  /** Immutable card holder; defaults to ownerId for older saved states. */
  originalOwnerId?: string;
  controllerId: string;
  /** Duo Avatars and card effects may explicitly forbid control changes. */
  controlChangeImmune?: boolean;
  isRested: boolean;
  isFaceUp: boolean;
  duoWithInstanceId?: string;
  attachedInstances: CardInstance[];
  continuousEffects?: ContinuousPowerEffect[];
  preventionShields?: PreventionShield[];
  /** Explicit typed event abilities; never inferred from printed card text. */
  triggerAbilities?: import('./triggerEngine').TriggerAbility[];
  /** Card-text activated and continuous abilities are registered only while this instance is on an active field. */
  registeredActivatedAbilities?: import('./cardTextAdapter').ParsedCardTextClause[];
  registeredContinuousAbilities?: import('./cardTextAdapter').ParsedCardTextClause[];
  cardTextContinuousEffects?: ContinuousPowerEffect[];
  /**
   * Phase 9.3: continuous effects compiled from a validated AI EffectAst.
   * Stored on a dedicated field — NEVER merged into
   * `cardTextContinuousEffects` — so the parser's re-registration inside
   * `recomputeContinuousEffects()` cannot overwrite or wipe AI registrations
   * (preserves the PR #53 fix). Applied only while the source sits on an
   * active field zone; leaving the field makes them vanish on the next
   * recompute, and re-entering re-applies them without duplication.
   */
  aiCompiledContinuousEffects?: ContinuousPowerEffect[];
  /**
   * Phase 10: 0-based AST clause indices of ACTIVATED / ONCE_PER_TURN abilities
   * already activated by this instance during the current turn. Cleared on
   * turn boundaries and whenever the instance leaves the field.
   */
  aiActivatedClausesThisTurn?: number[];
  /** Combat keywords granted by continuous auras (e.g. เสาธง grants ลูกฮึด); recomputed, never printed. */
  grantedKeywords?: string[];
  /** Keyword grants from one-shot effects with an optional turn-number expiry. */
  keywordGrants?: Array<{ keyword: string; sourceCardId: string; expiresAtTurnNumber?: number }>;
  /** Turn whose End Phase clears the post-attack "จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี" suppression. */
  readySuppressTurn?: number;
  destroyAtEndPhase?: { playerId: string; turnNumber: number };
  /** Temporary field identity overrides ("ข้ารับใช้ของ มนุษย์ดาว R18"); cleared upon leaving the field. */
  nameOverride?: string;
  /** Recomputed continuous additional names while active on field ("ถือว่ามีชื่อว่า ... ด้วย", BT11-033). */
  additionalNames?: string[];
  symbolOverride?: string;
  /** Tracks the source card name that summoned this Avatar ("ถ้า Avatar ใบนี้ถูก อัญเชิญมาด้วยความสามารถของ ...", BT09-026, BT05-004). */
  summonedByCardName?: string;
  /** Tracks the source card type that summoned this Avatar (e.g. 'Avatar' for BT05-004 Tristan). */
  summonedByCardType?: CardType;
  /** True when this Avatar was summoned by discarding GEM exactly equal to its Cost ("พอดี", e.g. BT05-001 กุ่ย นักเอาตัวรอด). */
  summonedWithExactGem?: boolean;
  /** Permanent field base-POWER bonus ("กัล มนุษย์ดาว R18"); cleared upon leaving the field. */
  basePowerMod?: number;
  /** Turn through which this field Avatar's abilities are blanked ("เชาว์ปัญญาลิง" / "ตัดเน็ต"). */
  abilitiesBlankedUntilTurnNumber?: number;
  /** Turn through which this Avatar is unaffected by opponent Magic Cards ("วีรชนชีวภาพ" BT05-042). */
  immuneToOpponentMagicUntilTurnNumber?: number;
  /** Recomputed continuous Magic-card immunity while active on field ("แบงค์ Miner" BT10-038 at >= 8 distinct names). */
  immuneToAllMagic?: boolean;
  /** Field Avatar instance IDs locking this Avatar from waking while they remain on Avatar Zone ("หมวดเงียบ" CC01-019). */
  wakeLockedByInstanceIds?: string[];
  /** Turn number when this card was placed on the Magic Zone ("หนังสือเอาตัวรอดของกุ่ย"). */
  placedOnMagicZoneTurn?: number;
  /** Turn number when this Land Magic was placed on the Land Magic Zone ("มวยทะเลลลลลล" ODY1-083). */
  placedOnLandTurn?: number;
  /** P1.1: Attack restriction until turn number (Infinity/999999 = permanent while on field). */
  cannotAttackUntilTurnNumber?: number;
  /** P1.1: Recomputed continuous "โจมตีไม่ได้" flag (cleared automatically if abilities are blanked). */
  cannotAttackContinuous?: boolean;
  /** P1.1: Attack target policy ("ต้องเลือก Avatar ใบนี้..." / "ไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตี"). */
  attackTargetPolicy?: {
    mustTargetThisFirst?: boolean;
    cannotBeTargeted?: boolean;
    cannotBeTargetedByColors?: string[];
  };
  /** P0.1: Redirect destination when destroyed (e.g. มะม่วง -> Magic Zone instead of Hell). */
  destructionRedirect?: {
    destination: 'magicZone' | 'darkDimension' | 'hand';
    destinationController: 'self' | 'owner';
    expiresAt?: EffectDuration;
  };
  /** Continuous base POWER override (e.g. BT12-014 ฮิมไลน์: base POWER becomes 7 while equipped with "สมบัติศักดิ์สิทธิ์"). */
  basePowerOverride?: number;
  /** Once-per-summon destruction replacement tracker (e.g. BT12-014 ฮิมไลน์); cleared when leaving avatarZone or freshly summoned. */
  usedDestructionReplacementOncePerSummon?: boolean;
  /** Continuous immunity to card abilities from cards with any of these Symbols (e.g. BT12-068 แอสคาลอน: ['นรก']). */
  immuneToCardSymbols?: string[];
  /** Granted by BT12-046 to the summoned "ต้นมะม่วง": Last Words moves to own Magic Zone when destroyed by opponent or "มะม่วง". */
  grantedMangoLastWords?: boolean;
  /** Granted by KD04-001 (Option 2): until End of Turn, destroying an opponent Avatar in battle deals 1 LIFE damage. */
  grantedBattleKillLifeDamageUntilTurnNumber?: number;
  /** Granted by KD04-012 (THE END): until End of Turn, attacking battles all opponent Avatars simultaneously. */
  grantedBattleAllOpponentAvatarsUntilTurnNumber?: number;
  /** Granted by BT06-001 (วิรูฬ นาคเกล็ดทอง) at Battle Phase start (POWER >= 7): LIFE Card flipped by this Avatar's attack has its ability suppressed until EOT. */
  suppressLifeEffectOnAttackUntilTurnNumber?: number;
  /** Granted by BT06-002 (ฉัพพยา นาคเกล็ดรุ้ง) at Battle Phase start (POWER >= 7): successful LIFE Card attack deals 2 LIFE Card damage until EOT. */
  doubleLifeDamageUntilTurnNumber?: number;
  /** BT11-068 ("หนึ่งเดียวเพื่อทุกอย่าง"): count of host transfers while on field (+1 POWER per transfer); cleared on leaving field. */
  oneForAllTransfers?: number;
  layerModifiers: {
    layer: 1 | 2 | 3 | 4;
    powerMod: number;
    powerSet?: number;
    /** Temporary Layer 0 base POWER override (e.g. CC01-046 "ปรับ POWER ตั้งต้น ... ให้กลายเป็น 0 จนจบ Battle Phase"). */
    basePowerSet?: number;
    nameMod?: string;
    symbolMod?: string;
    symbolNullified?: boolean;
    /** "นับเป็น Avatar {symbol X} ด้วย": additional Symbol appended after overrides. */
    symbolAdd?: string;
    /** Temporary or continuous Color override (e.g. BT11-019 "ถูกเปลี่ยนเป็น Avatar สีม่วง จนจบการต่อสู้นั้น"). */
    colorMod?: string;
    sourceCardId: string;
    /** Layer 4 combat status moves to this layer when the attack/combat ends (Rule Book 3.2 p.16). */
    transferToLayer?: 1 | 2;
    expiresAt?: EffectDuration;
    /** "กลับหลังหัน !!!": Cost/POWER swap writes the swapped Cost here until expiry. */
    costSet?: number;
    /** Continuous or temporary Cost modifier (e.g. BT09-075 ห้างโรงเกลือ: Cost -1). */
    costMod?: number;
  }[];
}

export type Phase = 'DRAW' | 'MAIN' | 'BATTLE' | 'END';

export type ReactionTriggerType =
  | 'AVATAR_SUMMONED'
  | 'MAGIC_PLAYED'
  | 'ABILITY_USED'
  | 'ATTACK_DECLARED'
  | 'AVATAR_TARGETED'
  | 'COMBAT_STARTED'
  | 'LIFE_ATTACK'
  | 'AVATAR_WOULD_BE_DESTROYED'
  | 'AVATAR_DESTROYED'
  | 'AVATAR_DESTROYED_IN_BATTLE'
  | 'BEFORE_PHASE_CHANGE';

export interface ReactionTrigger {
  type: ReactionTriggerType;
  actorId: string;
  targetInstanceId?: string;
  targetCardName?: string;
  sourceCardName?: string;
  sourceInstanceId?: string;
  nextPhase?: Phase;
  destroyedControllerIds?: string[];
  /** Metadata for each Avatar destroyed in the triggering battle or effect (used by RM01-021 etc.). */
  destroyedAvatars?: Array<{
    instanceId: string;
    name: string;
    controllerId: string;
    cost: number;
    isOnlyOne?: boolean;
  }>;
}

export type DeferredReactionAction =
  | {
      type: 'SUMMON_JUTI' | 'RESOLVE_MAGIC';
      actorId: string;
      sourceCard: CardInstance;
      paidCost?: boolean;
      targetAvatarId?: string;
    }
  | {
      type: 'AI_TURN_CONTINUATION';
      actorId: string;
      sourceCard: CardInstance;
      logs: string[];
    }
  | {
      type: 'ADVANCE_PHASE';
      actorId: string;
      nextPhase: Phase;
    }
  | {
      type: 'START_ATTACK';
      actorId: string;
      sourceCard: CardInstance;
      preferredTargetId?: string;
    }
  | {
      type: 'RESOLVE_COMBAT';
      actorId: string;
      sourceCard: CardInstance;
      targetPlayerId: string;
      targetAvatarId: string;
      checkedAvatarIds?: string[];
    }
  | {
      type: 'RESOLVE_LIFE_ATTACK';
      actorId: string;
      sourceCard: CardInstance;
      targetPlayerId: string;
    }
  | {
      type: 'RESOLVE_EFFECT_DESTROY';
      actorId: string;
      targetAvatarId: string;
      sourceCardType?: CardType;
      sourceCardSymbol?: string;
    }
  | {
      type: 'RESOLVE_ABILITY';
      actorId: string;
      sourceCard: CardInstance;
      abilityTrigger: 'CONSTRUCT_ACTIVATE' | 'CARD_TEXT_ACTIVATE' | 'AI_ACTIVATE';
      abilityIndex?: number;
      costInstanceIds?: string[];
      targetInstanceIds?: string[];
      selectedModalOptionIndex?: number;
    };

export interface PendingReactionCard {
  playerId: string;
  sourceCard: CardInstance;
  treatedAsReact: boolean;
}

export type ReactionChainEntry =
  | (PendingReactionCard & {
      entryType: 'REACT_MAGIC';
      targetAvatarId?: string;
      respondedTo: ReactionTrigger;
    })
  | {
      entryType: 'TRIGGER_ABILITY';
      sourceCardId: string;
      controllerId: string;
  triggerId: string;
  effects: import('./effectResolver').EffectDefinition[];
  costs?: import('./effectResolver').EffectCost[];
  conditions?: import('./effectResolver').EffectCondition[];
  cancelled: boolean;
  eventId: string;
  respondedTo: ReactionTrigger;
  }
  | {
  entryType: 'ACTIVATED_ABILITY';
      sourceCardId: string;
      controllerId: string;
      triggerId: string;
      effects: import('./effectResolver').EffectDefinition[];
      cancelled: boolean;
      eventId: string;
      respondedTo: ReactionTrigger;
      exitPreventionTargetId?: string;
    };

export interface ReactionWindow {
  id: string;
  trigger: ReactionTrigger;
  /** The initial timing/trigger that opened this window (Rulebook v3.2 pp. 18–19). */
  rootTrigger?: ReactionTrigger;
  /** Players who already passed on the root timing; locked out of retroactively playing root-timing Reacts when another player chains a new card. */
  rootTimingPassedPlayerIds?: string[];
  turnOwnerId: string;
  priorityPlayerId: string;
  passedPlayerIds: string[];
  /** The rulebook's opponent-first priority pass order, rotated after each response. */
  priorityOrder?: string[];
  /** Reactions are stored in play order and resolve from the end of this array. */
  chain?: ReactionChainEntry[];
  /** Monotonic window version used to reject stale/duplicate network commands. */
  revision?: number;
  pendingAction?: DeferredReactionAction;
  pendingReaction?: PendingReactionCard;
}

export interface PlayerState {
  id: string;
  name: string;
  seat: number;
  deck: CardInstance[];
  hand: CardInstance[];
  lifeDeck: CardInstance[];
  /** LIFE card abilities revealed by a successful attack, resolved at this player's next Main Phase. */
  pendingLifeEffects?: string[];
  avatarZone: CardInstance[]; // Max 4 Avatar, max 6 total including Tokens
  constructZone: CardInstance[]; // Max 3 unique names
  magicZone: CardInstance[]; // Unlimited (active/attached magic or relocated avatars)
  hell: CardInstance[]; // Graveyard
  darkDimension: CardInstance[]; // Banishment
  isCritical: boolean; // สถานะสาหัส
  reactMagicBudget: {
    ownTurnRemaining: number; // 1 per own turn
    opponentTurnRemaining: number; // 1 across opponent turns
  };
  usedMagicTypesThisTurn: Set<MagicSubtype>; // Max 1 per Magic Type per turn
  preventionShields?: PreventionShield[];
  /** Emblem-style game-wide summon restriction ("ตัวอะไรสักอย่างที่เป็นมิตรและพูดมาก"). */
  summonRestriction?: { color: string; symbol: string };
  /** Game-wide hand Cost reduction rules (e.g. "ตัวอะไรซักอย่าง" -2 Cost, min 2). */
  costReductionRules?: Array<{ nameMatch: string; amount: number; minCost: number }>;
  /** Card names recovered by "โรงบาล" locked from summoning, abilities, and attacking this turn. */
  hospitalRestrictedCardNamesThisTurn?: Record<string, number>;
  /** Effective names of Avatars summoned by this player during the current turn (used by เครื่องบิน Super Air). */
  summonedAvatarNamesThisTurn?: string[];
  /** Turn number through which this player may only summon Avatar "Super Air" (เครื่องบิน Super Air). */
  superAirOnlySummonUntilTurn?: number;
  /** Count of extra Normal Magic uses consumed per card name this turn (e.g. CC03-020 คุณโทนี่ เด็กช่าง Super Air). */
  extraNormalMagicUsesThisTurn?: Record<string, number>;
  /** P1.1 derived rule overrides (e.g. ฤาษี ภฤคุ allowing Symbol Normal/Mod/Land Magic on opponent's turn). */
  magicRuleOverrides?: {
    allowOpponentTurnMagicSymbols?: string[];
    unlimitedNormalMagic?: boolean;
    /** Bonus per-turn Normal Magic uses granted for specific card names (e.g. "เครื่องบิน Super Air": +1 per Tony). */
    extraNormalMagicCardQuota?: Record<string, number>;
  };
  /** P1.1 derived global locks (e.g. Overdose blocking opponent Avatar mill & scout). */
  activeActionLocks?: {
    blockAvatarMill?: boolean;
    blockAvatarScout?: boolean;
  };
  /** Derived continuous flag when opponent's active aura (e.g. BT10-045) keeps this player's top Deck card face-up. */
  topDeckFaceUp?: boolean;
  /** Turn number during which this player cannot use any React Magic (e.g. BT02-006 คนรวย). */
  reactMagicLockedTurn?: number;
  /** Turn-scoped hand Cost modifiers (e.g. BT10-013 พี่เจมส์ แก๊งขยะ: Avatar "พี่บูม แก๊งขยะ" Cost -1 until end of turn). */
  handCostModifiersThisTurn?: Array<{
    nameIncludes: string;
    exactName?: boolean;
    delta: number;
    expiresTurnNumber: number;
  }>;
  /** Effective Symbols of this player's Avatars that destroyed an opponent Avatar in battle this turn (e.g. CC03-003 พระอินทร์). */
  battleDestroyedOpponentAvatarSymbolsThisTurn?: string[];
  /** RM01-006 / BT06-006 อาเธอร์: Avatar names locked from attacking and using abilities until end of the stored turnNumber. */
  arthurLockedAvatarNamesUntilTurn?: Record<string, number>;
  /** Turn number on which this player already took a Main Phase action (used by BT10-057 "1 - 2 - 2" first-action requirement). */
  mainPhaseActionTakenOnTurn?: number;
  /** BT10-057 "1 - 2 - 2": skips this player's next Draw Phase draw. */
  skipNextDrawPhase?: boolean;
  /** BT10-057 "1 - 2 - 2": remaining own End Phases before Deck->Hand effect lock expires (set to 2 on cast -> expires at end of next own turn). */
  noDeckToHandLockOwnTurnsRemaining?: number;
}

export interface PendingExitPrevention {
  targetCardId: string;
  destination: 'deck' | 'hand' | 'lifeDeck' | 'avatarZone' | 'constructZone' | 'magicZone' | 'hell' | 'darkDimension' | 'landMagicZone' | 'removedFromGame';
  destinationPlayerId?: string;
  actorId: string;
  preventionPlayerId: string;
  effectMove?: boolean;
  deckPosition?: 'top' | 'bottom';
  cause: 'EFFECT' | 'COMBAT' | 'PLAYER_ACTION' | 'OTHER';
  expectedRevision: number;
  usedActivatedPrevention: boolean;
}

export interface DestructionReplacementCandidate {
  substituteInstanceId: string;
  sourceZone: 'avatarZone' | 'constructZone' | 'attached' | 'hell' | 'hand';
  hostInstanceId?: string;
  label: string;
  action: 'SEND_SUBSTITUTE_TO_HELL' | 'REDIRECT_TARGET' | 'EQUIP_FROM_HELL_REPLACEMENT' | 'HALVE_BASE_POWER_REPLACEMENT' | 'DISCARD_HAND_REPLACEMENT';
  redirectDestination?: 'magicZone' | 'hand' | 'darkDimension';
}

export interface PendingDestructionReplacement {
  targetCardId: string;
  targetOwnerId: string;
  decisionPlayerId: string;
  actorId: string;
  destination: PendingExitPrevention['destination'];
  destinationPlayerId?: string;
  deckPosition?: 'top' | 'bottom';
  effectMove?: boolean;
  cause: 'EFFECT' | 'COMBAT' | 'PLAYER_ACTION' | 'OTHER';
  candidates: DestructionReplacementCandidate[];
  expectedRevision: number;
}

export interface PendingDeckSearchVerification {
  deckOwnerId: string;
  searcherId: string;
  verifierPlayerIds: string[];
  expectedRevision: number;
}

/** Phase 5 room rule mode: Hybrid keeps every card playable, Auto-Strict allows only fully modeled cards. */
export type RoomRuleMode = 'HYBRID' | 'AUTO_STRICT';

/** Filter inputs for a manual Deck Search; mirrors DeckSearchCriteria without the code predicate. */
export interface ManualDeckSearchCriteria {
  types?: Card['type'][];
  colors?: string[];
  minCost?: number;
  maxCost?: number;
  nameIncludes?: string;
  symbols?: string[];
}

/** Structured, rule-bounded manual resolution action for UNSUPPORTED/AMBIGUOUS cards. */
export type ManualOverrideAction =
  | { kind: 'ADJUST_POWER'; instanceId: string; delta: number }
  | { kind: 'SET_WAKE_STATE'; instanceId: string; isRested: boolean }
  | { kind: 'MOVE_CARD'; instanceId: string; destination: 'deck' | 'hand' | 'avatarZone' | 'constructZone' | 'magicZone' | 'hell' | 'darkDimension'; destinationPlayerId?: string; deckPosition?: 'top' | 'bottom' }
  | { kind: 'DRAW_CARD'; playerId: string }
  | { kind: 'DISCARD_CARD'; instanceId: string }
  | { kind: 'ADJUST_LIFE'; playerId: string; face: 'up' | 'down' }
  /** Phase 8: opens an authorized pendingDeckChoice; Rule Book 3.2 mandates the post-search shuffle. */
  | { kind: 'MANUAL_SEARCH_DECK'; deckOwnerId: string; criteria: ManualDeckSearchCriteria; selectCount: number; destination: 'hand' | 'hell' | 'deck' }
  | { kind: 'MANUAL_SCOUT_DECK'; deckOwnerId: string; count: number; destination: 'hand' | 'hell' | 'deck'; selectedDeckPosition?: 'top' | 'bottom'; unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle' }
  | { kind: 'MANUAL_MILL_DECK'; deckOwnerId: string; count: number }
  | { kind: 'MANUAL_SHUFFLE_DECK'; deckOwnerId: string }
  /** Phase 8: opens an authorized pendingHellChoice over Hell / Dark Dimension recovery. */
  | { kind: 'MANUAL_HELL_CHOICE'; playerId: string; cardType: 'Avatar' | 'Construct' | 'Magic'; count: number; destination: 'hand' | 'deck_top' | 'deck_bottom' | 'avatarZone' | 'banish' }
  /** Phase 8: spawns a Token; the Avatar Zone keeps its 4 normal Avatar / 6 total cap. */
  | { kind: 'MANUAL_SPAWN_TOKEN'; playerId: string; name?: string; power?: number; color?: string }
  /** Phase 8: control change on a field Avatar; honours controlChangeImmune and Duo pairs. */
  | { kind: 'MANUAL_CHANGE_CONTROL'; instanceId: string; newControllerId: string }
  /** Phase 8.1: temporary control change; the previous controller is restored at the End Phase of the current turn. */
  | { kind: 'MANUAL_CHANGE_CONTROL_TEMPORARY'; instanceId: string; newControllerId: string }
  /** Phase 8.1: Symbol override on a field Avatar via a layer modifier; the printed Symbol is never mutated. */
  | { kind: 'MANUAL_SET_SYMBOL'; instanceId: string; symbol: string; duration: 'END_OF_TURN' | 'PERMANENT' }
  /** Manual status grant: adds a combat keyword (เตะไข่, ลูกฮึด, สามัคคี, …) to a field Avatar via keywordGrants. */
  | { kind: 'MANUAL_GRANT_KEYWORD'; instanceId: string; keyword: string; duration: 'END_OF_TURN' | 'PERMANENT' }
  /** Manual status removal: strips granted keyword entries (never the printed text) from a field Avatar. */
  | { kind: 'MANUAL_REMOVE_KEYWORD'; instanceId: string; keyword: string }
  /** Phase 8.1: executes a fully parsed activated ability through the engine pipeline (costs, targets, once-per-turn). */
  | { kind: 'MANUAL_ACTIVATE_ABILITY'; sourceInstanceId: string; abilityIndex: number; costInstanceIds: string[]; targetInstanceIds: string[] }
  /** Universal Manual Resolver: summon an Avatar from hand into a chosen Avatar Zone slot (1-based). */
  | { kind: 'SUMMON_FROM_HAND'; playerId: string; handInstanceId: string; slotIndex: number };

export interface ManualOverrideContext {
  cardInstanceId?: string;
  cardName?: string;
  cardText?: string;
  cardStatus?: 'UNSUPPORTED' | 'AMBIGUOUS' | 'VERIFIED_WORKING';
  fallbackReason?: string;
}

/** A submitted manual override awaits Confirm/Reject approval from every other player. */
export interface PendingManualOverride {
  action: ManualOverrideAction;
  /** Phase 8: optional multi-step queue for one card's effect; applied all-or-nothing after approval. */
  actions?: ManualOverrideAction[];
  actorId: string;
  expectedRevision: number;
  commandId: string;
  approvals: string[];
  rejections: string[];
  /** AD_MUA: every surviving player other than the actor must approve; DUEL leaves this implicit. */
  requiredApproverIds?: string[];
  context?: ManualOverrideContext;
}

export interface PendingDeckChoice {
  kind: 'SCOUT' | 'SEARCH';
  deckOwnerId: string;
  actorId: string;
  authorizedViewerId: string;
  candidateInstanceIds: string[];
  /** Optional subset of candidateInstanceIds eligible for selection when scouting shows all cards. */
  selectableInstanceIds?: string[];
  minSelect: number;
  maxSelect: number;
  destination: 'hand' | 'hell' | 'deck' | 'avatarZone' | 'landMagicZone' | 'magicZone';
  /** When destination is 'avatarZone', whether the summoned Avatar enters with จุติ. */
  summonWithJuti?: boolean;
  /** Source card name when scouting (used for "สอดแนม ด้วย ความสามารถของ สุวรรณ" triggers). */
  scoutSourceName?: string;
  selectedDeckPosition?: 'top' | 'bottom';
  unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle';
  topOrderAllowed?: boolean;
  bottomOrderAllowed?: boolean;
  expectedRevision: number;
  commandId?: string;
}

export interface PendingHellChoice {
  effectKind: 'recover_from_hell' | 'summon_from_hell' | 'banish_from_hell' | 'equip_from_hell_to_self';
  playerId: string;
  actorId: string;
  authorizedViewerId: string;
  candidateInstanceIds: string[];
  minSelect: number;
  maxSelect: number;
  cardType: 'Avatar' | 'Construct' | 'Magic' | 'ANY';
  names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }>;
  /** Optional exact card name exclusion (e.g. BT11-002 excluding "ไอ้นัท คนข้ามเวลา"). */
  excludeExactName?: string;
  /** Optional Text Box substring filter ("ที่มี ... อยู่ใน Text Box", e.g. ค่ายบางระจัน). */
  textBoxIncludes?: string;
  /** Optional Magic subtype filter ("นำ Normal Magic … จากนรก"). */
  magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
  color?: string;
  symbol?: string;
  powerAtMost?: number;
  gemAtLeast?: number;
  costAtLeast?: number;
  costAtMost?: number;
  /** Optional total Cost cap across all selected cards (e.g. CC02-011 Option 1: total Cost <= 8). */
  totalCostAtMost?: number;
  /** When true, candidateInstanceIds may come from any player's Hell (e.g. CC02-011). */
  allPlayersHell?: boolean;
  excludeOnlyOne?: boolean;
  destination: 'deck_top' | 'deck_bottom' | 'deck_shuffle' | 'hand' | 'banish' | 'avatarZone' | 'magicZone' | 'attach_to_avatar';
  /** Host Avatar instanceId on playerId's Avatar Zone when destination === 'attach_to_avatar'. */
  attachHostInstanceId?: string;
  destinationPlayerId?: string;
  renameTo?: string;
  setSymbolTo?: string;
  hospitalRestrict?: boolean;
  rested?: boolean;
  /** When true, every selected card must have a distinct printed name (e.g. PRMO-140 จุติ). */
  uniqueNamesOnly?: boolean;
  /** Optional permanent Layer 3 POWER bonus applied when summoned from Hell (e.g. BT12-046 +2 POWER). */
  grantPowerBonus?: number;
  /** Optional Mango Last Words grant applied when summoned from Hell (e.g. BT12-046). */
  grantMangoLastWords?: boolean;
  expectedRevision: number;
  commandId?: string;
}

export interface ModalChoiceOption {
  index: number;
  label: string;
  legal: boolean;
  unavailableReason?: string;
}

export interface PendingModalChoice {
  kind:
    | 'KD01_015'
    | 'CC02_011'
    | 'KD02_001_SCOUT'
    | 'KD02_007_MILLED'
    | 'KD02_014_MILLED'
    | 'CC03_019_LAST_WORDS'
    | 'CC03_044_HAND_SUMMON'
    | 'OPPONENT_HAND_REVEAL_TO_DECK_TOP'
    | 'BT10_021_CHOICE'
    | 'BT09_032_KEEP_ONE'
    | 'BT10_040_SOURCE_CHOICE'
    | 'CC01_050_CHOICE'
    | 'CC01_050_DISCARD_HAND'
    | 'CC01_050_SUMMON_MAGIC_ZONE'
    | 'PRMO_153_TARGET'
    | 'BT10_003_CHOICE'
    | 'CC03_049_DESTROY_OPPONENT_MAGIC'
    | 'KD04_004_EVOLVE_MIGRAINE'
    | 'CC03_004_BATTLE_EVOLVE'
    | 'CC01_045_SHOP_RULE_MODE'
    | 'CC01_045_SHOP_RULE_TARGET'
    | 'KD04_001_CRITICAL_MIGRAINE_MODAL'
    | 'KD04_012_TARGET_MIGRAINE'
    | 'BT10_031_CHOICE'
    | 'BT10_031_HELL_TO_MAGIC'
    | 'BT07_027_DISCARD_TO_5'
    | 'BT07_027_REWARD_CHOICE'
    | 'BT07_027_STEAL_TARGET'
    | 'BT02_043_RPS_CASTER'
    | 'BT02_043_RPS_OPPONENT'
    | 'BT02_043_DESTROY_TARGET'
    | 'BT11_068_TRANSFER_TARGET'
    | 'CC03_001_SUMMON_NARAI'
    | 'CC03_001_DESTROY_TARGET'
    | 'CC03_001_BUFF_ALLY'
    | 'CC03_003_HELL_RECOVER'
    | 'CC03_003_ONLY_DISCARD'
    | 'BT09_001_PICK_HELL_SHIVA'
    | 'BT09_001_DEBUFF_TARGET'
    | 'CC03_042_SELECT_AVATAR_1'
    | 'CC03_042_SELECT_AVATAR_2'
    | 'BT05_004_TRISTAN_DESTROY'
    | 'BT08_059_CLARENT_DESTROY_MAGIC'
    | 'CC01_007_EVOLVE_HERO'
    | 'CC01_014_EQUIP_TARGET'
    | 'CC01_014_TRANSFER_TARGET'
    | 'PRMO_059_DISCARD_HAND'
    | 'PRMO_059_DESTROY_TARGET';
  playerId: string;
  actorId: string;
  authorizedViewerId: string;
  sourceCardInstanceId?: string;
  sourceCardName: string;
  promptLabel: string;
  options: ModalChoiceOption[];
  expectedRevision: number;
  commandId?: string;
  cleanupMagicToHell?: boolean;
  hellTargetId?: string;
  deckTargetId?: string;
  /** Pre-selected target Avatar instanceId carried across multi-step modals (e.g. PRMO-059 discard -> destroy). */
  targetAvatarId?: string;
  /** CC01-045 chosen branch when selecting a field target in step 2. */
  shopRuleAction?: 'SEND_OPPONENT_TO_HELL' | 'RETURN_FIELD_TO_DECK_SHUFFLE';
  /** BT02-043 ("ฉุบสั่งตาย") RPS metadata; rpsCasterChoice is redacted from non-authorized viewers in multiplayer. */
  rpsCasterId?: string;
  rpsOpponentId?: string;
  rpsCasterChoice?: 'ROCK' | 'PAPER' | 'SCISSORS';
  rpsRound?: number;
  /** Optional map of option index -> card instanceId (e.g. CC03-044 hand summon selection; redacted for non-authorized viewers). */
  optionCardIds?: Record<number, string>;
  /** Optional map of option index -> source zone ('hand' | 'deck') for mixed-zone choices (e.g. CC01-007 evolve; redacted for non-authorized viewers). */
  optionZones?: Record<number, 'hand' | 'deck'>;
}

export type PendingChoiceContinuation =
  | {
      kind: 'KD01_015_STEP2';
      actorId: string;
      playerId: string;
      deckTargetId?: string;
      sourceCardInstanceId?: string;
      cleanupMagicToHell?: boolean;
    }
  | {
      kind: 'BT11_057_POST_SUMMON';
      actorId: string;
      playerId: string;
      sourceCardInstanceId?: string;
    }
  | {
      kind: 'BT07_058_STEP2_HELL';
      actorId: string;
      playerId: string;
      remainingCandidateIds: string[];
      sourceCardInstanceId?: string;
      cleanupMagicToHell?: boolean;
    }
  | {
      kind: 'POST_SUMMON_COST_FOLLOWUP';
      actorId: string;
      playerId: string;
      remainingWilaiwanCount?: number;
      deferredSummonJuti?: { summonedInstanceId: string; paidCost: boolean };
    }
  | {
      kind: 'CC02_035_DRAW';
      actorId: string;
      playerId: string;
      count: number;
    }
  | {
      kind: 'BT10_040_FOLLOWUP';
      actorId: string;
      playerId: string;
    }
  | {
      kind: 'MAGIC_CLEANUP_TO_HELL';
      actorId: string;
      sourceCardInstanceId: string;
    }
  | {
      kind: 'BT05_014_LANCELOT_POST_SUMMON';
      actorId: string;
      playerId: string;
      sourceCardName: string;
    }
  | {
      kind: 'RM01_006_ARTHUR_STEP2_SUMMON';
      actorId: string;
      playerId: string;
      sourceCardName: string;
    }
  | {
      kind: 'RM01_006_ARTHUR_POST_SUMMON';
      actorId: string;
      playerId: string;
      sourceCardName: string;
    };

export type TopDeckGuessType = 'Avatar' | 'Magic' | 'Construct';

export interface PendingTopDeckGuess {
  id: string;
  casterPlayerId: string;
  targetPlayerId: string;
  actorId: string;
  sourceInstanceId?: string;
  sourceCardName: string;
  allowedGuesses: TopDeckGuessType[];
  scoutCount: number;
  onMatchEffects: import('./effectResolver').EffectDefinition[];
  onMissEffects: import('./effectResolver').EffectDefinition[];
  cleanupMagicToHell?: boolean;
  expectedRevision: number;
  commandId?: string;
}

export type DelayedEndPhaseActionKind =
  | 'DESTROY_AVATAR'
  | 'BOUNCE_TO_HAND'
  | 'BANISH'
  | 'RETURN_TO_DECK_SHUFFLE';

export interface DelayedEndPhaseAction {
  id: string;
  instanceId: string;
  triggerPlayerId: string | 'ANY';
  dueTurnNumber: number;
  action: DelayedEndPhaseActionKind;
  expectedZone?: 'avatarZone' | 'constructZone' | 'magicZone' | 'landMagicZone' | 'attached' | 'any_field';
  actorId: string;
  sourceCardName?: string;
}

export interface PendingHandReveal {
  id: string;
  kind?: 'HAND_REVEAL' | 'DECK_SCOUT' | 'CARD_REVEAL';
  viewerId: string;
  targetPlayerId: string;
  sourceCardName: string;
  subtitle?: string;
  cards: CardInstance[];
  totalHandCount: number;
  turnNumber: number;
  expectedRevision: number;
}

export type InteractiveTriggerPromptKind = 'TARGET' | 'COST' | 'MODAL' | 'DICE';

/**
 * Phase 11.2b: Synchronous queue entry for a Phase 11.1-validated AI trigger
 * whose clause passed All-or-Nothing preflight with `NEEDS_INPUT` (target, cost,
 * modal choice, or dice roll) and awaits controller selection via UI.
 */
export interface PendingInteractiveTrigger {
  id: string;
  eventId: string;
  sourceInstanceId: string;
  card: Card;
  controllerId: string;
  eventType: import('./gameEvents').GameEvent['type'];
  clauseIndex: number;
  ast: import('./ai/effectAst').AiEffectAst;
  promptKind: InteractiveTriggerPromptKind;
  frequency?: 'EACH_EVENT' | 'ONCE_PER_TURN';
  eventSubjectInstanceId?: string;
  turnNumber: number;
}

export interface GameState {
  id: string;
  mode: 'DUEL' | 'AD_MUA';
  playerOrder: string[]; // Player IDs in clockwise turn order
  currentTurnPlayerIndex: number;
  currentPhase: Phase;
  turnNumber: number;
  roundNumber: number;
  players: Record<string, PlayerState>;
  landMagicZone: CardInstance | null; // 1 shared global slot
  reactionWindow?: ReactionWindow;
  reactionSequence?: number;
  /** Player IDs who enabled Hold Priority / Bluff Mode (pause Reaction Windows even with 0 legal actions). */
  holdPriorityPlayerIds?: string[];
  pendingEndPhaseDiscardPlayerId?: string;
  /** Revision captured when End Phase discard selection opens; commands must match it. */
  pendingEndPhaseDiscardRevision?: number;
  pendingExitPrevention?: PendingExitPrevention;
  pendingDestructionReplacement?: PendingDestructionReplacement;
  /** Private Deck operation choice; card identities are projected only to authorized viewers. */
  pendingDeckChoice?: PendingDeckChoice;
  /** Private Hell recovery choice; card identities are projected only to authorized viewers. */
  pendingHellChoice?: PendingHellChoice;
  /** Modal choice ("เลือกปฏิบัติ"): active player chooses one of the legal printed options. */
  pendingModalChoice?: PendingModalChoice;
  /** Zero-leak top-deck guess prompt ("ประกาศประเภทของการ์ดใบบนสุด..."). */
  pendingTopDeckGuess?: PendingTopDeckGuess;
  /** Private read-only reveal of opponent's hand scoped strictly to `viewerId`. */
  pendingHandReveal?: PendingHandReveal;
  /** Chained follow-up after an intermediate Hell/Deck selection resolves (e.g. "ทำทั้ง 1) และ 2)" or Limbo cleanup). */
  pendingChoiceContinuation?: PendingChoiceContinuation;
  /** Public confirmation required by Rule Book 3.2 p.3 when a Deck Search finds no target. */
  pendingDeckSearchVerification?: PendingDeckSearchVerification;
  /** Phase 5 Hybrid mode: staged manual resolution awaiting opponent Confirm/Reject approval. */
  pendingManualOverride?: PendingManualOverride;
  /** Authoritative winner determined by alternative win conditions (e.g. Super Air รหัสดำ) or match end. */
  winnerId?: string;
  winReason?: string;
  /** Room rule mode chosen at room creation; defaults to HYBRID for older states. */
  ruleMode?: RoomRuleMode;
  /** Monotonic revision for command preconditions and duplicate-command rejection. */
  stateRevision?: number;
  /** Recent idempotency keys for accepted multiplayer commands. */
  processedCommandIds?: string[];
  /** Opening dice roll (d6) per player id; present only when turn order was decided by dice. */
  openingRolls?: Record<string, number>;
  battleContext?: {
    attackerInstanceId: string;
    /** 'PENDING' = declared (rested + snapshot taken) but the target is not confirmed yet. */
    targetType: 'AVATAR' | 'CONSTRUCT' | 'LIFE' | 'PENDING';
    targetPlayerId?: string;
    targetInstanceId?: string;
    step: 1 | 2 | 3 | 4 | 5;
    snapshotPower: number;
    unityHelpers: string[];
    isDirectEggKick: boolean; // เตะไข่
    /** Step 2 completed: Layer 3 Snapshot taken and เมื่อโจมตี abilities triggered. */
    onAttackTriggered?: boolean;
    /** Step 3 completed: Opponent โล่มนุษย์ redirect opportunity resolved. */
    humanShieldResolved?: boolean;
    /** Step 3 completed: Attack target confirmed and เมื่อถูกโจมตี / เป็นเป้าหมายการโจมตี abilities triggered. */
    targetConfirmed?: boolean;
    /** Step 3 metadata: true when Opponent redirected the attack via โล่มนุษย์. */
    redirectedByShield?: boolean;
    /** Step 4 computed Net POWER (POWER สุทธิ). */
    computedAttackerPower?: number;
    computedDefenderPower?: number;
    /** "กระบองแสง คทาวุธ" (BT05-065): opponent cannot use React Magic until end of this battle. */
    blockOpponentReactMagic?: boolean;
    /** "ทะลุบ้านทะลุโกศ" (BT09-061): flips opponent top LIFE when watched Avatar destroys an enemy Avatar in combat. */
    battleWinLifeFlipWatchers?: Array<{ controllerId: string; watchedAvatarId: string; targetPlayerId: string }>;
  };
  eventLog: Array<{
    timestamp: number;
    type: string;
    description: string;
    actorId: string;
  }>;
  gameEvents?: Array<{ sequence: number; event: import('./gameEvents').GameEvent }>;
  /** Turn-scoped keys for structured once-per-turn triggered abilities. */
  triggerUsage?: string[];
  /** Match-scoped once-per-game ability usage per player (e.g. BT11-024 เพนกวิ้น ฮัท 1/game cap). */
  usedOncePerGameCards?: Record<string, string[]>;
  /** Most recent authoritative deterministic d6 roll (e.g. KD04-014 ไบโพล่า ชิลด์) for UI/multiplayer sync. */
  lastDiceRoll?: {
    value: number;
    actorId: string;
    sourceCardName: string;
    sourceInstanceId: string;
    targetInstanceId?: string;
    succeeded: boolean;
    turnNumber: number;
    eventId: string;
  };
  /** Per-turn execution caps prevent EACH_EVENT triggers from creating unbounded loops. */
  triggerLoopCounts?: Record<string, number>;
  /** Event ids already fully dispatched to triggers, preventing duplicate/reentrant loops. */
  processedTriggerEventIds?: string[];
  /** Phase 11.2b: Synchronous queue of NEEDS_INPUT AI-bridged triggers awaiting controller selection. */
  pendingInteractiveTriggers?: PendingInteractiveTrigger[];
  /** Activated protection attempts already used for a particular leaving-card event. */
  preventionAttempts?: string[];
  /**
   * Temporary control changes (e.g. "แอสการ์ดคือสถานที่ไม่ใช่ผู้คน") that must be
   * restored to the previous controller when the recorded turn ends.
   */
  temporaryControlChanges?: TemporaryControlChange[];
  /**
   * "พี่หน่วง" (BT06-024): Avatars relocated into a Magic Zone that must be
   * summoned to their controller's Avatar Zone at the start of that player's
   * next Main Phase.
   */
  pendingDelayedSummons?: Array<{ instanceId: string; playerId: string; registeredTurnNumber: number }>;
  /**
   * Delayed End Phase self-exit / destruction / bounce / banish actions bound
   * to specific field `instanceId`s (Phase 12.3).
   */
  pendingDelayedEndPhaseActions?: DelayedEndPhaseAction[];
  /**
   * "จอย มนุษย์ดาว R18" (BT06-016): Avatars summoned from Magic Zone that must
   * return to their controller's Magic Zone during End Phase of that turn.
   */
  pendingMagicZoneReturns?: Array<{ instanceId: string; playerId: string; turnNumber: number }>;
  /**
   * Rule Book 3.2 Game Setup step 3 (p.19): the opening-hand Mulligan gate.
   * Set to the player who may still replace cards; cleared once every player
   * has resolved (or skipped) their Mulligan, before the Turn 1 Draw Phase.
   */
  pendingMulliganPlayerId?: string;
  /** Player ids that already resolved their opening-hand Mulligan, in resolution order. */
  mulliganCompletedPlayerIds?: string[];
  /** Ad-Mua: player ids eliminated from the match, in elimination order. */
  eliminatedPlayerIds?: string[];
  /** Ad-Mua elimination history (who, which round, why) for the event feed and UI. */
  eliminations?: Array<{ playerId: string; roundNumber: number; reason: string }>;
  /**
   * The player who opened the current round. `roundNumber` increments when the
   * turn rotation returns to this player; eliminatePlayer reassigns it to the
   * next surviving player when the round starter is eliminated.
   */
  roundStartPlayerId?: string;
}

export interface TemporaryControlChange {
  instanceId: string;
  /** Controller of the Avatar immediately before the temporary change. */
  previousControllerId: string;
  /** Controller holding the Avatar until the end of the recorded turn or owner's next Draw Phase. */
  temporaryControllerId: string;
  /** Turn when the temporary control change was recorded (or whose End Phase restores control when expiresAtOwnerNextDrawPhaseEnd is unset). */
  turnNumber: number;
  /** BT07-027 Option 3: restore control at the end of the original owner's next Draw Phase instead of End Phase. */
  expiresAtOwnerNextDrawPhaseEnd?: boolean;
  /** Original owner whose next Draw Phase end restores control. */
  ownerId?: string;
}
