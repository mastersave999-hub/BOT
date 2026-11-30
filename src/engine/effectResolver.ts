import type { CardInstance, GameState } from './types';
import { changeAvatarControl, getOriginalOwnerId, moveCardBetweenZones, validateGameState } from './gameRules';
import { runGameTransaction } from './gameTransaction';
import { preventTargeting } from './prevention';
import { appendGameEvents } from './gameEvents';
import { recomputeContinuousEffects } from './continuousEffects';
import { resolveDeckChoice, scoutCards } from './deckOperations';
import { beginHellChoice, resolveHellChoice } from './hellChoice';
import { calculateEffectiveCost, calculateEffectiveSymbol, calculateNetPower } from './layers';

export type EffectCondition =
  | { kind: 'player_has_avatar'; playerId: string; nameIncludes: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_has_avatar_symbol'; playerId: string; symbol: string }
  | { kind: 'player_hell_count'; playerId: string; minimum: number; cardType?: string; nameIncludes?: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_zone_count'; playerId: string; zone: 'avatarZone' | 'hand' | 'lifeDeck'; comparison: 'at_least' | 'at_most'; value: number }
  | { kind: 'player_has_construct'; playerId: string; nameIncludes: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_has_land_magic'; playerId: string; nameIncludes: string; matching?: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }
  | { kind: 'player_is_critical'; playerId: string }
  | { kind: 'target_exists'; targetId: string };

export type EffectCost =
  | { kind: 'discard_from_hand'; playerId: string; instanceIds: string[] }
  | { kind: 'sacrifice_avatar'; playerId: string; instanceId: string }
  | { kind: 'mill'; playerId: string; count: number };

export type EffectDefinition =
  | { kind: 'draw'; playerId: string; count: number }
  | { kind: 'modify_power'; targetId: string; amount: number; layer?: 1 | 2 | 4; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE'; permanent?: boolean }
  | { kind: 'schedule_avatar_destruction'; targetId: string; playerId: string }
  | { kind: 'set_power'; targetId: string; value: number; layer: 1 | 2 | 4; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE' }
  | { kind: 'change_symbol'; targetId: string; symbol: string; layer: 1 | 2; expiresAt?: 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE' }
  | { kind: 'flip_life'; playerId: string; face: 'up' | 'down'; count: number; allowWhileCritical?: boolean; random?: boolean }
  | { kind: 'search_to_hand'; playerId: string; instanceIds: string[]; name: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'; cardType: string; shuffle: boolean }
  | { kind: 'search_deck_or_hell_to_hand'; playerId: string; name: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME'; cardType: string; count: number }
  | { kind: 'reset_power'; targetId: string }
  | { kind: 'destroy_avatar'; targetId: string }
  | { kind: 'bounce_avatar'; targetId: string }
  | { kind: 'banish_avatar'; targetId: string }
  | { kind: 'destroy_construct' | 'bounce_construct' | 'banish_construct'; targetId: string }
  | { kind: 'return_to_deck'; instanceIds: string[]; position: 'shuffle' | 'top' | 'bottom' }
  | { kind: 'sacrifice_avatar'; targetId: string }
  | { kind: 'scout_cards'; playerId: string; count: number; destination?: 'hand' | 'hell' | 'deck'; deckPosition?: 'top' | 'bottom'; selectionMin?: number; selectionMax?: number; unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle' }
  | { kind: 'mill'; playerId: string; count: number }
  | { kind: 'destroy_opponent_avatars'; actorId: string }
  | { kind: 'recover_from_hell'; playerId: string; count: number; instanceIds: string[]; destination: 'deck_top' | 'deck_bottom' | 'hand' | 'banish'; cardType?: 'Avatar' | 'Construct' | 'Magic'; magicSubtype?: 'Normal' | 'Modification' | 'React' | 'Land'; names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }> }
  | { kind: 'summon_from_hell'; playerId: string; instanceId: string; rested?: boolean; cardType?: 'Avatar'; names?: Array<{ value: string; matching: 'DELIMITED_WORD_SEQUENCE' | 'EXACT_CARD_NAME' }>; symbol?: string; powerAtMost?: number }
  | { kind: 'change_avatar_control'; targetId: string; controllerId: string }
  | { kind: 'change_avatar_control_temporary'; targetId: string; controllerId: string }
  | { kind: 'cancel_chain_entry'; targetId: string }
  | { kind: 'cancel_pending_magic' }
  | { kind: 'grant_keyword'; targetId: string; playerId: string; keyword: string; expiresAtTurnNumberOffset?: number }
  | { kind: 'relocate_avatar_to_magic_zone'; targetId: string; controllerId: string }
  | { kind: 'schedule_delayed_summon'; targetId: string; playerId: string }
  | { kind: 'swap_cost_and_power'; targetId: string; expiresAt: 'END_OF_BATTLE' }
  | { kind: 'destroy_magic_or_land_card'; actorId: string }
  | { kind: 'bounce_avatar_from_magic_zone'; targetId: string; actorId: string }
  | { kind: 'suppress_ready_after_attack'; targetId: string };

export type EffectPlanStep = { kind: 'cost'; cost: EffectCost } | { kind: 'effect'; effect: EffectDefinition };

export interface EffectPlan {
  actorId: string;
  conditions?: EffectCondition[];
  costs?: EffectCost[];
  effects: EffectDefinition[];
  /** Card type of the ability's source, matched against printed DESTRUCTION shield conditions. */
  sourceCardType?: string;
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
  if (cost.kind === 'mill') {
    if (!Number.isSafeInteger(cost.count) || cost.count < 0) return null;
    let next = state;
    const milled: string[] = [];
    for (const card of player.deck.slice(0, cost.count)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: cost.playerId, destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card), effectMove: true, cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
      milled.push(card.instanceId);
    }
    if (milled.length) next = appendGameEvents(next, [{
      type: 'DECK_MILLED', playerId: cost.playerId, cardInstanceIds: milled,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:cost-mill:${cost.playerId}:${milled.join(',')}`
    }]);
    return next;
  }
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
  const escaped = name.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s\\p{P}])${escaped}(?=$|[\\s\\p{P}])`, 'u').test(cardName);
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

const defaultHandlers: Record<EffectDefinition['kind'], EffectHandler> = {
  draw: ({ state, plan, effect }) => {
    if (effect.kind !== 'draw' || !Number.isInteger(effect.count) || effect.count < 0) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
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
    return next;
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
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer ?? 1, powerMod: effect.amount, sourceCardId: `effect-${effect.targetId}-${state.eventLog.length}`,
        ...(effect.permanent ? {} : { expiresAt: effect.expiresAt ?? 'END_OF_TURN' })
      }]
    });
    return { ...state, players: { ...state.players, [found.playerId]: { ...player, avatarZone } } };
  },
  set_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'set_power' || !Number.isFinite(effect.value)) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    if (effect.kind !== 'change_symbol' || !effect.symbol.trim()) return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
    if (targeting.prevented) return targeting.state;
    const player = state.players[found.playerId];
    const avatarZone = player.avatarZone.map(avatar => avatar.instanceId !== effect.targetId ? avatar : {
      ...avatar,
      layerModifiers: [...avatar.layerModifiers, {
        layer: effect.layer, powerMod: 0, symbolMod: effect.symbol,
        sourceCardId: `effect-symbol-${effect.targetId}-${state.eventLog.length}`,
        expiresAt: effect.expiresAt ?? 'END_OF_TURN'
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
    const next = { ...state, players: { ...state.players, [effect.playerId]: {
      ...player, lifeDeck: player.lifeDeck.map(card => selectedIds.has(card.instanceId)
        ? { ...card, isFaceUp: effect.face === 'up' } : card)
    } } };
    return effect.face === 'up' ? appendGameEvents(next, selected.map((card, index) => ({
      type: 'LIFE_REVEALED' as const, instanceId: card.instanceId, playerId: effect.playerId,
      actorId: plan.actorId, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:life-revealed:${card.instanceId}:${index}`
    }))) : next;
  },
  search_to_hand: ({ state, plan, effect }) => {
    if (effect.kind !== 'search_to_hand' || !state.players[effect.playerId] || !effect.instanceIds.length ||
      new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    const owner = state.players[effect.playerId];
    const selected = effect.instanceIds.map(id => owner.deck.find(card => card.instanceId === id));
    if (selected.some(card => !card || card.card.type !== effect.cardType || !matchesExpectedName(card.card.name, effect.name, effect.matching))) return null;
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
    return next;
  },
  reset_power: ({ state, plan, effect }) => {
    if (effect.kind !== 'reset_power') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    const found = findAvatar(state, effect.targetId) ??
      state.playerOrder.flatMap(playerId => (state.players[playerId]?.magicZone ?? [])
        .filter(item => item.instanceId === effect.targetId)
        .map(item => ({ playerId, avatar: item })))[0];
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
    if (targeting.prevented) return targeting.state;
    const movement = moveCardBetweenZones(state, {
      instanceId: effect.targetId, actorId: plan.actorId, destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true, cause: 'EFFECT',
      ...(plan.sourceCardType ? { preventionContext: { sourceCardType: plan.sourceCardType } } : {})
    });
    if (!movement.ok) return null;
    return movement.state;
  },
  bounce_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'bounce_avatar') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
    if (targeting.prevented) return targeting.state;
    const destination = effect.kind === 'bounce_construct' ? 'hand' : effect.kind === 'banish_construct' ? 'darkDimension' : 'hell';
    const moved = moveCardBetweenZones(state, { instanceId: found.instanceId, actorId: plan.actorId,
      destination, destinationPlayerId: getOriginalOwnerId(found), effectMove: true, cause: 'EFFECT' });
    return moved.ok ? moved.state : null;
  },
  bounce_construct: ({ state, plan, effect }) => defaultHandlers.destroy_construct({ state, plan, effect }),
  banish_construct: ({ state, plan, effect }) => defaultHandlers.destroy_construct({ state, plan, effect }),
  return_to_deck: ({ state, plan, effect }) => {
    if (effect.kind !== 'return_to_deck' || effect.instanceIds.length === 0 || new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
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
    if (effect.position !== 'shuffle') return next;
    const player = next.players[ownerId];
    const deck = [...player.deck];
    const random = deterministicRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:return:${effect.instanceIds.join(',')}`);
    for (let index = deck.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
    }
    const shuffled = { ...next, players: { ...next.players, [player.id]: { ...player, deck } } };
    return appendGameEvents(shuffled, [{ type: 'DECK_SHUFFLED', playerId: player.id, cardCount: deck.length,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-return-shuffle:${effect.instanceIds.join(',')}` }]);
  },
  sacrifice_avatar: ({ state, plan, effect }) => {
    if (effect.kind !== 'sacrifice_avatar') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId !== plan.actorId) return null;
    const moved = moveCardBetweenZones(state, { instanceId: effect.targetId, actorId: plan.actorId,
      destination: 'hell', destinationPlayerId: getOriginalOwnerId(found.avatar), effectMove: true, playerMandated: true });
    return moved.ok ? moved.state : null;
  },
  scout_cards: ({ state, effect }) => {
    if (effect.kind !== 'scout_cards') return null;
    const result = scoutCards(state, effect.playerId, effect.count, {
      ...(effect.destination ? { destination: effect.destination } : {}),
      ...(effect.deckPosition ? { selectedDeckPosition: effect.deckPosition } : {}),
      ...(effect.destination && effect.selectionMin !== undefined ? { minSelect: effect.selectionMin } : {}),
      ...(effect.destination && effect.selectionMax !== undefined ? { maxSelect: effect.selectionMax } : {}),
      ...(effect.destination && effect.unselectedDeckPosition ? { unselectedDeckPosition: effect.unselectedDeckPosition } : {}),
      ...(effect.destination === 'deck' && effect.deckPosition === 'top' ? { topOrderAllowed: true } : {})
    });
    if (!result.ok) return null;
    if (effect.destination) return result.state;
    const pending = result.state.pendingDeckChoice;
    if (!pending) return null;
    const completed = resolveDeckChoice(result.state, effect.playerId, [], pending.expectedRevision);
    return completed.ok ? completed.state : null;
  },
  mill: ({ state, plan, effect }) => {
    if (effect.kind !== 'mill' || !Number.isSafeInteger(effect.count) || effect.count < 0) return null;
    const player = state.players[effect.playerId];
    if (!player) return null;
    let next = state;
    const milled: string[] = [];
    for (const card of player.deck.slice(0, effect.count)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId, destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(card), effectMove: true, cause: 'EFFECT'
      });
      if (!moved.ok) return null;
      next = moved.state;
      milled.push(card.instanceId);
    }
    const emitted = [];
    if (milled.length) emitted.push({
      type: 'DECK_MILLED' as const, playerId: effect.playerId, cardInstanceIds: milled,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-mill:${milled.join(',')}`
    });
    if (effect.count > 0 && next.players[effect.playerId].deck.length === 0) emitted.push({
      type: 'PLAYER_DECKED_OUT' as const, playerId: effect.playerId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-text-deck-out:${effect.playerId}`
    });
    if (emitted.length) next = appendGameEvents(next, emitted);
    return next;
  },
  destroy_opponent_avatars: ({ state, plan, effect }) => {
    if (effect.kind !== 'destroy_opponent_avatars' || effect.actorId !== plan.actorId) return null;
    let next = state;
    for (const playerId of state.playerOrder) {
      if (playerId === effect.actorId) continue;
      const avatars = next.players[playerId]?.avatarZone ?? [];
      for (const avatar of avatars) {
        const moved = moveCardBetweenZones(next, {
          instanceId: avatar.instanceId, actorId: plan.actorId, destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(avatar), effectMove: true, cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
      }
    }
    return next;
  },
  recover_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'recover_from_hell' || !Number.isInteger(effect.count) || effect.count < 1 ||
      (effect.instanceIds.length !== 0 && effect.instanceIds.length !== effect.count) || new Set(effect.instanceIds).size !== effect.instanceIds.length) return null;
    const player = state.players[effect.playerId];
    if (effect.instanceIds.length === 0) {
      if (!effect.cardType) return null;
      const choice = beginHellChoice(state, {
        effectKind: 'recover_from_hell', playerId: effect.playerId, actorId: plan.actorId, authorizedViewerId: plan.actorId,
        count: effect.count, cardType: effect.cardType, names: effect.names, destination: effect.destination
      });
      return choice.ok ? choice.state : null;
    }
    if (!player) return null;
    const cards = effect.instanceIds.map(id => player.hell.find(card => card.instanceId === id));
    if (cards.some(card => !card || card.card.type === 'Life')) return null;
    if (effect.magicSubtype && cards.some(card => card!.card.subtype !== effect.magicSubtype)) return null;
    let next = state;
    for (const card of cards as CardInstance[]) {
      const toDeck = effect.destination === 'deck_top' || effect.destination === 'deck_bottom';
      const moved = moveCardBetweenZones(next, {
        instanceId: card.instanceId, actorId: plan.actorId,
        destination: toDeck ? 'deck' : effect.destination === 'banish' ? 'darkDimension' : 'hand',
        destinationPlayerId: getOriginalOwnerId(card), effectMove: true,
        ...(toDeck ? { deckPosition: effect.destination === 'deck_top' ? 'top' as const : 'bottom' as const } : {})
      });
      if (!moved.ok) return null;
      next = moved.state;
      if (toDeck) {
        const owner = next.players[getOriginalOwnerId(card)];
        next = { ...next, players: { ...next.players, [owner.id]: {
          ...owner, deck: owner.deck.map(item => item.instanceId === card.instanceId ? { ...item, isFaceUp: false } : item)
        } } };
      }
    }
    return next;
  },
  change_avatar_control: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_avatar_control') return null;
    const moved = changeAvatarControl(state, plan.actorId, effect.targetId, effect.controllerId);
    return moved.ok ? moved.state : null;
  },
  change_avatar_control_temporary: ({ state, plan, effect }) => {
    if (effect.kind !== 'change_avatar_control_temporary') return null;
    const found = findAvatar(state, effect.targetId);
    if (!found || found.avatar.controllerId === effect.controllerId) return null;
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    const pending = state.reactionWindow?.pendingAction;
    if (effect.kind !== 'cancel_pending_magic' || !state.reactionWindow || pending?.type !== 'RESOLVE_MAGIC' ||
      pending.sourceCard.card.ruleTextProtected || /#(?=\s|[ก-๙])/.test(pending.sourceCard.card.mainEffect ?? '')) return null;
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
  },
  summon_from_hell: ({ state, plan, effect }) => {
    if (effect.kind !== 'summon_from_hell') return null;
    if (!effect.instanceId && effect.cardType === 'Avatar') {
      const choice = beginHellChoice(state, {
        effectKind: 'summon_from_hell', playerId: effect.playerId, actorId: plan.actorId, authorizedViewerId: plan.actorId,
        count: 1, cardType: 'Avatar', names: effect.names, symbol: effect.symbol, powerAtMost: effect.powerAtMost,
        destination: 'avatarZone', rested: effect.rested
      });
      return choice.ok ? choice.state : null;
    }
    const player = state.players[effect.playerId];
    const card = player?.hell.find(item => item.instanceId === effect.instanceId && item.card.type === 'Avatar');
    if (!player || !card) return null;
    const moved = moveCardBetweenZones(state, {
      instanceId: effect.instanceId, actorId: plan.actorId, destination: 'avatarZone',
      destinationPlayerId: effect.playerId, effectMove: true
    });
    if (!moved.ok) return null;
    const updated = moved.state.players[effect.playerId];
    return { ...moved.state, players: { ...moved.state.players, [effect.playerId]: {
      ...updated, avatarZone: updated.avatarZone.map(item => item.instanceId === effect.instanceId
        ? { ...item, isFaceUp: true, isRested: effect.rested ?? false, layerModifiers: [] }
        : item)
    } } };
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
      const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
    if (targeting.prevented) return targeting.state;
    const controller = state.players[effect.controllerId];
    if (!controller) return null;
    // Relocation is not destruction: move the Avatar between zones directly so
    // DESTRUCTION shields are not consumed (Rule Book 3.2 Magic Zone relocation).
    const withoutAvatar = {
      ...state,
      players: { ...state.players, [found.playerId]: {
        ...state.players[found.playerId],
        avatarZone: state.players[found.playerId].avatarZone.filter(avatar => avatar.instanceId !== effect.targetId)
      } }
    };
    const targetPlayer = withoutAvatar.players[effect.controllerId];
    return { ...withoutAvatar, players: { ...withoutAvatar.players, [effect.controllerId]: {
      ...targetPlayer, magicZone: [...targetPlayer.magicZone, found.avatar]
    } } };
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
    const targeting = preventTargeting(state, plan.actorId, effect.targetId);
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
  }
};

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
    const player = 'playerId' in condition ? state.players[condition.playerId] : undefined;
    const passed = condition.kind === 'player_has_avatar'
      ? !!player?.avatarZone.some(avatar => condition.matching === 'EXACT_CARD_NAME'
        ? avatar.card.name.trim() === condition.nameIncludes
        : condition.matching === 'DELIMITED_WORD_SEQUENCE'
          ? matchesExpectedName(avatar.card.name, condition.nameIncludes, 'DELIMITED_WORD_SEQUENCE')
          : avatar.card.name.includes(condition.nameIncludes))
      : condition.kind === 'player_has_avatar_symbol'
        ? !!player?.avatarZone.some(avatar => calculateEffectiveSymbol(avatar)?.includes(condition.symbol))
        : condition.kind === 'player_hell_count'
          ? !!player && player.hell.filter(card => (condition.cardType === undefined || card.card.type === condition.cardType) &&
            (condition.nameIncludes === undefined || (condition.matching === 'EXACT_CARD_NAME'
              ? card.card.name.trim() === condition.nameIncludes
              : condition.matching === 'DELIMITED_WORD_SEQUENCE'
                ? matchesExpectedName(card.card.name, condition.nameIncludes, 'DELIMITED_WORD_SEQUENCE')
                : card.card.name.includes(condition.nameIncludes)))).length >= condition.minimum
          : condition.kind === 'player_zone_count'
            ? !!player && (condition.comparison === 'at_least'
              ? player[condition.zone].length >= condition.value
              : player[condition.zone].length <= condition.value)
            : condition.kind === 'player_has_construct'
              ? !!player && player.constructZone.some(construct => condition.matching === 'EXACT_CARD_NAME'
                ? construct.card.name.trim() === condition.nameIncludes
                : matchesExpectedName(construct.card.name, condition.nameIncludes, condition.matching ?? 'DELIMITED_WORD_SEQUENCE'))
            : condition.kind === 'player_has_land_magic'
              ? !!state.landMagicZone && matchesExpectedName(state.landMagicZone.card.name, condition.nameIncludes, condition.matching ?? 'DELIMITED_WORD_SEQUENCE')
            : condition.kind === 'player_is_critical'
              ? !!player?.isCritical
              : condition.kind === 'target_exists' && !!findAvatar(state, condition.targetId);
    if (!passed) return fail(state, 'effect condition failed');
  }
  for (const effect of plannedEffects) {
    if (!effect || !Object.hasOwn(defaultHandlers, effect.kind)) return fail(state, 'unsupported effect');
    if ('count' in effect && (!Number.isInteger(effect.count) || effect.count < 0)) return fail(state, 'invalid effect count');
    if ('amount' in effect && !Number.isFinite(effect.amount)) return fail(state, 'invalid effect value');
    // Dynamic-target kinds resolve their target inside the handler (empty targetId
    // is the documented deterministic-AUTO selection, not a missing binding).
    const dynamicTarget = ('targetId' in effect) && !effect.targetId &&
      (effect.kind === 'bounce_avatar_from_magic_zone' || effect.kind === 'grant_keyword');
    if (('targetId' in effect) && effect.kind !== 'cancel_chain_entry' && !dynamicTarget && effect.targetId !== '' &&
      !state.playerOrder.some(playerId => Object.values(state.players[playerId]).some(zone => Array.isArray(zone) && zone.some(card => card && typeof card === 'object' && 'instanceId' in card && card.instanceId === effect.targetId)))) return fail(state, 'invalid effect target');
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
      if (step.kind === 'cost') {
        const paid = applyCost(staged, step.cost);
        if (!paid) return fail(state, 'cost cannot be paid');
        staged = paid;
      } else if (!applyEffect(step.effect)) {
        return fail(state, `effect handler rejected ${step.effect.kind}`);
      }
    }
  } else {
    for (const cost of plan.costs ?? []) {
      const paid = applyCost(staged, cost);
      if (!paid) return fail(state, 'cost cannot be paid');
      staged = paid;
    }
    for (const effect of plan.effects) {
      if (!applyEffect(effect)) return fail(state, `effect handler rejected ${effect.kind}`);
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
  const events = plannedEffects.flatMap((effect, index) => {
    const choicePending = effect.kind === 'recover_from_hell' && effect.instanceIds.length === 0 ||
      effect.kind === 'summon_from_hell' && !effect.instanceId;
    return choicePending ? [] : [{ type: 'EFFECT_RESOLVED' as const, actorId: plan.actorId,
      effectKind: effect.kind, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${plan.actorId}:${index}:${effect.kind}` }];
  });
  const transaction = runGameTransaction(state, draft => {
    const result = resolveEffectPlanInTransaction(draft, plan, handlers);
    if (!result.ok) {
      failure = result;
      return null;
    }
    return result.state;
  }, events);
  if (transaction.ok === false) return fail(state, failure?.reason ?? transaction.reason);
  return { ok: true, state: transaction.state, logs: [] };
}
