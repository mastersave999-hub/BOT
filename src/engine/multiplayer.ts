import type { Card, CardInstance, GameState, ManualOverrideAction, ManualOverrideContext, RoomRuleMode } from './types';
import { validateGameState } from './gameRules';
import { isNormalMagicTreatedAsReact } from './reactionEngine';
import { deckViolatesAutoStrict } from './hybridMode';
import { parseCardText } from './cardTextAdapter';

const HIDDEN_PRIVATE_CARD: Card = {
  printId: 'hidden-private-card',
  name: 'Hidden card',
  type: 'Token',
  soi: 1,
  cost: 0,
  gem: 0,
  power: 0,
  color: 'ไร้สี',
  rarity: 'C',
  mainEffect: '',
  isOnlyOne: false,
  isBias: false,
  isCollab: false,
  imageUrl: 'https://cdn.bottcg.com/cards/card-back.png'
};

const FACE_DOWN_LIFE_CARD: Card = {
  printId: 'hidden-life-card',
  name: 'Face-down LIFE',
  type: 'Life',
  soi: 1,
  cost: 0,
  gem: 0,
  power: 0,
  color: 'ไร้สี',
  rarity: 'C',
  mainEffect: '',
  isOnlyOne: false,
  isBias: false,
  isCollab: false,
  imageUrl: 'https://cdn.bottcg.com/cards/card-back.png'
};

/** Strip card identity from face-down LIFE cards before sending a state to a peer. */
export function redactLifeCardsInSetup(setup: PlayerSetup): PlayerSetup {
  return { ...setup, lifeDeck: setup.lifeDeck.map(() => FACE_DOWN_LIFE_CARD) };
}

export function restoreOwnLifeCardsFromSetup(
  state: GameState,
  setup: PlayerSetup,
  playerId: string
): GameState {
  const player = state.players[playerId];
  if (!player) return state;
  let changed = false;
  const lifeDeck = player.lifeDeck.map((card, index) => {
    const knownCard = setup.lifeDeck[index];
    if (!knownCard || card.card.printId !== 'hidden-life-card') return card;
    changed = true;
    return { ...card, card: knownCard };
  });
  if (!changed) return state;
  return { ...state, players: { ...state.players, [playerId]: { ...player, lifeDeck } } };
}

export function redactLifeCardsForViewer(state: GameState, viewerId: string): GameState {
  const inspectedCardIds = new Set([
    ...(state.pendingDeckChoice?.authorizedViewerId === viewerId ? state.pendingDeckChoice.candidateInstanceIds : []),
    ...(state.pendingHellChoice?.authorizedViewerId === viewerId ? state.pendingHellChoice.candidateInstanceIds : []),
  ]);
  const gameEvents = state.gameEvents?.map(({ sequence, event }) => {
    if (event.type === 'CARD_DRAWN' && event.playerId !== viewerId) {
      const { instanceId: _privateInstanceId, ...publicEvent } = event;
      return { sequence, event: publicEvent };
    }
    if (event.type === 'DECK_SCOUTED' && event.viewerId !== viewerId) {
      return { sequence, event: { ...event, cardInstanceIds: [] } };
    }
    if (event.type === 'DECK_SEARCHED' && event.destination !== 'hell' && event.actorId !== viewerId) {
      const { instanceId: _privateInstanceId, found: privateFound, ...publicEvent } = event;
      return { sequence, event: event.found === false ? { ...publicEvent, found: false } : publicEvent };
    }
    return { sequence, event };
  });
  return {
    ...state,
    players: Object.fromEntries(
      Object.entries(state.players).map(([playerId, player]) => [
        playerId,
        playerId === viewerId
          ? player
          : {
              ...player,
              hand: player.hand.map(card => ({ ...card, card: HIDDEN_PRIVATE_CARD, isFaceUp: false })),
              deck: player.deck.map((card, index) =>
                inspectedCardIds.has(card.instanceId) || (index === 0 && Boolean(player.topDeckFaceUp) && card.isFaceUp)
                  ? card
                  : { ...card, card: HIDDEN_PRIVATE_CARD, isFaceUp: false }),
              lifeDeck: player.lifeDeck.map(card =>
                card.isFaceUp ? card : { ...card, card: FACE_DOWN_LIFE_CARD }
              )
            }
      ])
    ),
    pendingDeckChoice: state.pendingDeckChoice && state.pendingDeckChoice.authorizedViewerId !== viewerId
      ? {
          ...state.pendingDeckChoice,
          candidateInstanceIds: [],
          selectableInstanceIds: undefined,
          topOrderAllowed: undefined,
          bottomOrderAllowed: undefined,
          minSelect: 0,
          maxSelect: 0
        }
      : state.pendingDeckChoice,
    pendingHellChoice: state.pendingHellChoice && state.pendingHellChoice.authorizedViewerId !== viewerId
      ? { ...state.pendingHellChoice, candidateInstanceIds: [], minSelect: 0, maxSelect: 0 }
      : state.pendingHellChoice,
    pendingModalChoice: state.pendingModalChoice && state.pendingModalChoice.authorizedViewerId !== viewerId
      ? {
          ...state.pendingModalChoice,
          hellTargetId: undefined,
          deckTargetId: undefined,
          optionCardIds: undefined,
          ...(state.pendingModalChoice.kind === 'CC03_044_HAND_SUMMON'
            ? {
                options: state.pendingModalChoice.options.map(opt => ({
                  ...opt,
                  label: opt.index === state.pendingModalChoice!.options.length ? 'ไม่อัญเชิญ' : 'ตัวเลือกจากบนมือ (ซ่อน)'
                }))
              }
            : state.pendingModalChoice.kind === 'OPPONENT_HAND_REVEAL_TO_DECK_TOP'
              ? {
                  options: state.pendingModalChoice.options.map(opt => ({
                    ...opt,
                    label: 'การ์ดบนมือฝ่ายตรงข้าม (รอเลือกแสดง)'
                  }))
                }
              : {})
        }
      : state.pendingModalChoice,
    pendingTopDeckGuess: state.pendingTopDeckGuess && state.pendingTopDeckGuess.casterPlayerId !== viewerId
      ? { ...state.pendingTopDeckGuess, onMatchEffects: [], onMissEffects: [] }
      : state.pendingTopDeckGuess,
    pendingHandReveal: state.pendingHandReveal && state.pendingHandReveal.viewerId !== viewerId
      ? undefined
      : state.pendingHandReveal,
    pendingChoiceContinuation: state.pendingChoiceContinuation && state.pendingChoiceContinuation.actorId !== viewerId
      ? undefined
      : state.pendingChoiceContinuation,
    ...(gameEvents ? { gameEvents } : {})
  };
}

export function restoreHiddenZonesFromCanonical(
  incoming: GameState,
  canonical: GameState,
  senderPlayerId: string
): GameState {
  const players = { ...incoming.players };
  for (const [playerId, incomingPlayer] of Object.entries(incoming.players)) {
    if (playerId === senderPlayerId) continue;
    const knownPlayer = canonical.players[playerId];
    if (!knownPlayer) continue;
    const knownInstances = new Map<string, (typeof knownPlayer.hand)[number]>();
    const collect = (cards: typeof knownPlayer.hand) => cards.forEach(card => knownInstances.set(card.instanceId, card));
    collect(knownPlayer.hand);
    collect(knownPlayer.deck);
    collect(knownPlayer.lifeDeck);
    collect(knownPlayer.avatarZone);
    collect(knownPlayer.constructZone);
    collect(knownPlayer.magicZone);
    collect(knownPlayer.hell);
    collect(knownPlayer.darkDimension);
    const restoreZone = (cards: typeof incomingPlayer.hand, forceFaceUp = false) => cards.map(card => {
      const known = knownInstances.get(card.instanceId);
      return known
        ? { ...known, isFaceUp: forceFaceUp ? true : card.isFaceUp }
        : { ...card, card: HIDDEN_PRIVATE_CARD };
    });
    players[playerId] = {
      ...incomingPlayer,
      // A hand is always face-up for its owner. The incoming flag comes from the
      // sender's redacted view (face-down), so it must never clobber our own hand.
      hand: restoreZone(incomingPlayer.hand, true),
      deck: restoreZone(incomingPlayer.deck),
      lifeDeck: incomingPlayer.lifeDeck.map(card => {
        const known = knownPlayer.lifeDeck.find(item => item.instanceId === card.instanceId);
        return known ? { ...known, isFaceUp: card.isFaceUp } : { ...card, card: FACE_DOWN_LIFE_CARD };
      })
    };
  }
  let pendingHandReveal = incoming.pendingHandReveal;
  if (pendingHandReveal && pendingHandReveal.targetPlayerId !== senderPlayerId) {
    const canonicalTarget = canonical.players[pendingHandReveal.targetPlayerId];
    if (canonicalTarget && pendingHandReveal.cards.some(card => card.card.printId === 'hidden-private-card')) {
      const knownTargetCards = new Map<string, (typeof canonicalTarget.hand)[number]>();
      const collectTarget = (cards: typeof canonicalTarget.hand) => cards.forEach(card => knownTargetCards.set(card.instanceId, card));
      collectTarget(canonicalTarget.deck);
      collectTarget(canonicalTarget.hand);
      collectTarget(canonicalTarget.avatarZone);
      collectTarget(canonicalTarget.constructZone);
      collectTarget(canonicalTarget.magicZone);
      collectTarget(canonicalTarget.hell);
      collectTarget(canonicalTarget.darkDimension);
      collectTarget(canonicalTarget.lifeDeck);
      pendingHandReveal = {
        ...pendingHandReveal,
        cards: pendingHandReveal.cards.map(card => {
          if (card.card.printId !== 'hidden-private-card') return card;
          const known = knownTargetCards.get(card.instanceId);
          return known ? { ...known, isFaceUp: true } : card;
        })
      };
    }
  }
  return { ...incoming, players, ...(pendingHandReveal !== incoming.pendingHandReveal ? { pendingHandReveal } : {}) };
}

export function isGameStateValidForSync(state: GameState): boolean {
  if (validateGameState(state) !== null) return false;
  return everyAiContinuousRegistrationWellFormed(state);
}

/** Phase 9.3 registration bridge caps, mirrored here so forged syncs fail closed. */
const MAX_AI_CONTINUOUS_EFFECTS = 4;

const AI_CONTINUOUS_STRING_FIELDS: readonly string[] = [
  'symbolMod', 'targetSymbol', 'grantKeyword', 'symbolAdd', 'targetNameIncludes', 'requiresAllyNamed', 'replaceDestructionForAllyNamed'
];

/**
 * Phase 9.5 host hardening: `aiCompiledContinuousEffects` may only enter a
 * synced state through the deterministic registration bridge, whose invariants
 * are mirrored here structurally — bounded count, layer 1/2 with the
 * self-targeting rule, bounded integers, and typed optional fields. A guest
 * cannot smuggle arbitrary aura payloads (e.g. +9999 POWER) through PeerJS.
 */
export function areAiContinuousEffectsWellFormed(effects: unknown): boolean {
  if (!Array.isArray(effects) || effects.length > MAX_AI_CONTINUOUS_EFFECTS) return false;
  return effects.every(effect => {
    if (!effect || typeof effect !== 'object' || Array.isArray(effect)) return false;
    const candidate = effect as Record<string, unknown>;
    if ((candidate.layer !== 1 && candidate.layer !== 2) ||
      !Number.isSafeInteger(candidate.powerMod) || Math.abs(candidate.powerMod as number) > 999) return false;
    const directLayer1 = candidate.targetSelf === true || candidate.onlyAttachedHost === true;
    if (directLayer1 && candidate.layer !== 1) return false;
    if (!directLayer1 && candidate.layer !== 2) return false;
    if (candidate.targetSelf !== undefined && typeof candidate.targetSelf !== 'boolean') return false;
    if (candidate.cannotBeAttackTarget !== undefined && typeof candidate.cannotBeAttackTarget !== 'boolean') return false;
    if (candidate.revealOpponentTopDeck !== undefined && typeof candidate.revealOpponentTopDeck !== 'boolean') return false;
    for (const field of AI_CONTINUOUS_STRING_FIELDS) {
      if (candidate[field] !== undefined && (typeof candidate[field] !== 'string' || (candidate[field] as string).length > 120)) return false;
    }
    if (candidate.targetCardType !== undefined && !['Avatar', 'Construct', 'Life'].includes(candidate.targetCardType as string)) return false;
    if (candidate.targetController !== undefined && !['SOURCE_CONTROLLER', 'OPPONENT', 'ANY'].includes(candidate.targetController as string)) return false;
    if (candidate.targetSymbols !== undefined && (!Array.isArray(candidate.targetSymbols) || candidate.targetSymbols.length > 8 ||
      candidate.targetSymbols.some(symbol => typeof symbol !== 'string' || symbol.length > 60))) return false;
    if (candidate.perFaceUpLifePower !== undefined &&
      (!Number.isSafeInteger(candidate.perFaceUpLifePower) || Math.abs(candidate.perFaceUpLifePower as number) > 99)) return false;
    if (candidate.perSymbolCountPower !== undefined) {
      const perSymbol = candidate.perSymbolCountPower as Record<string, unknown>;
      if (!perSymbol || typeof perSymbol !== 'object' || Array.isArray(perSymbol) ||
        typeof perSymbol.symbol !== 'string' || perSymbol.symbol.length > 60 ||
        !Number.isSafeInteger(perSymbol.amount) || Math.abs(perSymbol.amount as number) > 99) return false;
    }
    return true;
  });
}

const MAX_AI_ACTIVATED_CLAUSES = 12;

/** Phase 10: per-turn AI activated clause indices must be unique integers in 0..11. */
export function areAiActivatedClausesWellFormed(clauses: unknown): boolean {
  if (!Array.isArray(clauses) || clauses.length > MAX_AI_ACTIVATED_CLAUSES) return false;
  const seen = new Set<number>();
  for (const idx of clauses) {
    if (!Number.isSafeInteger(idx) || (idx as number) < 0 || (idx as number) >= MAX_AI_ACTIVATED_CLAUSES || seen.has(idx as number)) {
      return false;
    }
    seen.add(idx as number);
  }
  return true;
}

function instanceAiRegistrationsWellFormed(card: CardInstance): boolean {
  return areAiContinuousEffectsWellFormed(card.aiCompiledContinuousEffects ?? []) &&
    areAiActivatedClausesWellFormed(card.aiActivatedClausesThisTurn ?? []) &&
    card.attachedInstances.every(instanceAiRegistrationsWellFormed);
}

function everyAiContinuousRegistrationWellFormed(state: GameState): boolean {
  return Object.values(state.players).every(player =>
    [...player.avatarZone, ...player.constructZone, ...player.magicZone, ...player.hell,
      ...player.darkDimension, ...player.hand, ...player.deck, ...player.lifeDeck]
      .every(instanceAiRegistrationsWellFormed)) &&
    (!state.landMagicZone || instanceAiRegistrationsWellFormed(state.landMagicZone));
}

function collectPlayerCardInstances(player: GameState['players'][string]): CardInstance[] {
  const result: CardInstance[] = [];
  const pending = [
    ...player.deck, ...player.hand, ...player.lifeDeck, ...player.avatarZone,
    ...player.constructZone, ...player.magicZone, ...player.hell, ...player.darkDimension
  ];
  while (pending.length > 0) {
    const card = pending.pop()!;
    result.push(card);
    pending.push(...card.attachedInstances);
  }
  return result;
}

/**
 * Ad-Mua eliminations shrink playerOrder. A post-elimination order is legal only when
 * it is a strict order-preserving subsequence of the previous order and every removed
 * seat is recorded as eliminated with empty board zones — forged insertions, turn
 * reordering, and removals of live players stay rejected.
 */
function isEliminationSafePlayerOrder(previous: GameState, incoming: GameState): boolean {
  if (JSON.stringify(incoming.playerOrder) === JSON.stringify(previous.playerOrder)) return true;
  if (incoming.mode !== 'AD_MUA') return false;
  const removedIds = previous.playerOrder.filter(id => !incoming.playerOrder.includes(id));
  if (removedIds.length === 0) return false;
  const eliminatedIds = new Set([...(previous.eliminatedPlayerIds ?? []), ...(incoming.eliminatedPlayerIds ?? [])]);
  let cursor = 0;
  if (!incoming.playerOrder.every(id => {
    const index = previous.playerOrder.indexOf(id, cursor);
    if (index === -1) return false;
    cursor = index + 1;
    return true;
  })) return false;
  return removedIds.every(id => {
    if (!eliminatedIds.has(id)) return false;
    const player = incoming.players[id];
    if (!player) return false;
    return (['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const)
      .every(zone => player[zone].length === 0);
  });
}

function sameInstanceOrder(a: readonly CardInstance[], b: readonly CardInstance[]): boolean {
  return a.length === b.length && a.every((card, index) => card.instanceId === b[index]?.instanceId);
}

function sameLifeDeckState(a: readonly CardInstance[], b: readonly CardInstance[]): boolean {
  return a.length === b.length && a.every((card, index) =>
    card.instanceId === b[index]?.instanceId && card.isFaceUp === b[index]?.isFaceUp
  );
}

function isLegalMulliganSync(previous: GameState, incoming: GameState, senderPlayerId: string): boolean {
  if (!previous.pendingMulliganPlayerId || previous.pendingMulliganPlayerId !== senderPlayerId) return false;
  if (
    previous.pendingEndPhaseDiscardPlayerId || previous.pendingDeckChoice || previous.pendingHellChoice || previous.pendingModalChoice ||
    previous.pendingDeckSearchVerification || previous.pendingExitPrevention || previous.pendingDestructionReplacement || previous.reactionWindow ||
    incoming.pendingEndPhaseDiscardPlayerId || incoming.pendingDeckChoice || incoming.pendingHellChoice || incoming.pendingModalChoice ||
    incoming.pendingDeckSearchVerification || incoming.pendingExitPrevention || incoming.pendingDestructionReplacement || incoming.reactionWindow ||
    incoming.pendingManualOverride
  ) {
    return false;
  }
  if (
    incoming.turnNumber !== previous.turnNumber ||
    incoming.currentTurnPlayerIndex !== previous.currentTurnPlayerIndex ||
    incoming.currentPhase !== previous.currentPhase ||
    incoming.roundNumber !== previous.roundNumber ||
    incoming.landMagicZone?.instanceId !== previous.landMagicZone?.instanceId
  ) {
    return false;
  }

  const prevCompleted = previous.mulliganCompletedPlayerIds ?? [];
  if (prevCompleted.includes(senderPlayerId)) return false;
  const expectedCompleted = [...prevCompleted, senderPlayerId];
  const incomingCompleted = incoming.mulliganCompletedPlayerIds ?? [];
  if (
    incomingCompleted.length !== expectedCompleted.length ||
    !expectedCompleted.every((id, index) => incomingCompleted[index] === id)
  ) {
    return false;
  }
  const expectedNextPending = previous.playerOrder.find(id => !expectedCompleted.includes(id));
  if (incoming.pendingMulliganPlayerId !== expectedNextPending) return false;

  for (const [playerId, prevPlayer] of Object.entries(previous.players)) {
    const nextPlayer = incoming.players[playerId];
    if (!nextPlayer) return false;
    if (
      !sameInstanceOrder(prevPlayer.avatarZone, nextPlayer.avatarZone) ||
      !sameInstanceOrder(prevPlayer.constructZone, nextPlayer.constructZone) ||
      !sameInstanceOrder(prevPlayer.magicZone, nextPlayer.magicZone) ||
      !sameInstanceOrder(prevPlayer.hell, nextPlayer.hell) ||
      !sameInstanceOrder(prevPlayer.darkDimension, nextPlayer.darkDimension) ||
      !sameLifeDeckState(prevPlayer.lifeDeck, nextPlayer.lifeDeck) ||
      prevPlayer.isCritical !== nextPlayer.isCritical ||
      prevPlayer.usedMagicTypesThisTurn.size !== nextPlayer.usedMagicTypesThisTurn.size
    ) {
      return false;
    }

    if (playerId !== senderPlayerId) {
      if (!sameInstanceOrder(prevPlayer.hand, nextPlayer.hand) || !sameInstanceOrder(prevPlayer.deck, nextPlayer.deck)) {
        return false;
      }
      continue;
    }

    if (nextPlayer.hand.length !== prevPlayer.hand.length || nextPlayer.deck.length !== prevPlayer.deck.length) {
      return false;
    }
    const prevPool = [...prevPlayer.hand, ...prevPlayer.deck].map(card => card.instanceId).sort();
    const nextPool = [...nextPlayer.hand, ...nextPlayer.deck].map(card => card.instanceId).sort();
    if (prevPool.length !== nextPool.length || !prevPool.every((id, index) => id === nextPool[index])) {
      return false;
    }
  }

  return true;
}

export function isLegalGameStateSync(previous: GameState, incoming: GameState, senderPlayerId: string): boolean {
  if (previous.winnerId) return false;
  if (incoming.winnerId !== undefined && !incoming.players[incoming.winnerId]) return false;
  if (!isGameStateValidForSync(incoming) || incoming.id !== previous.id || incoming.mode !== previous.mode || incoming.ruleMode !== previous.ruleMode ||
    !isEliminationSafePlayerOrder(previous, incoming) ||
    Object.keys(incoming.players).sort().join('|') !== Object.keys(previous.players).sort().join('|') ||
    Object.entries(previous.players).some(([id, player]) => incoming.players[id]?.seat !== player.seat)) return false;
  // Phase 9.5: AI-compiled continuous registrations anchor auras to ACTIVE field
  // zones only. A registration on a card in a private zone (hand/deck/LIFE/Hell/
  // dark dimension) has no legal source and must fail closed.
  for (const player of Object.values(incoming.players)) {
    for (const zone of ['deck', 'hand', 'lifeDeck', 'hell', 'darkDimension'] as const) {
      if (player[zone].some(card =>
        card.aiCompiledContinuousEffects?.length ||
        card.aiActivatedClausesThisTurn?.length ||
        card.attachedInstances.some(attached =>
          attached.aiCompiledContinuousEffects?.length || attached.aiActivatedClausesThisTurn?.length))) return false;
    }
  }
  if (previous.pendingMulliganPlayerId) {
    return isLegalMulliganSync(previous, incoming, senderPlayerId);
  }
  if (incoming.pendingMulliganPlayerId ||
    (incoming.mulliganCompletedPlayerIds?.length ?? 0) !== (previous.mulliganCompletedPlayerIds?.length ?? 0)) {
    return false;
  }
  const activePlayerId = previous.playerOrder[previous.currentTurnPlayerIndex];
  if (!activePlayerId || senderPlayerId !== activePlayerId || previous.pendingEndPhaseDiscardPlayerId || previous.pendingDeckChoice || previous.pendingHellChoice || previous.pendingModalChoice || previous.pendingTopDeckGuess || previous.pendingDeckSearchVerification || previous.pendingExitPrevention || previous.pendingDestructionReplacement) return false;
  const outgoingPlayer = previous.players[activePlayerId];
  const incomingOutgoingPlayer = incoming.players[activePlayerId];
  const completedDrawPhase = previous.currentPhase === 'DRAW' && incoming.currentPhase === 'MAIN' &&
    incoming.currentTurnPlayerIndex === previous.currentTurnPlayerIndex && incoming.turnNumber === previous.turnNumber;
  if (completedDrawPhase) {
    if (Object.values(incoming.players).some(player => player.usedMagicTypesThisTurn.size !== 0)) return false;
  } else {
    for (const [playerId, player] of Object.entries(previous.players)) {
      const nextUsedTypes = incoming.players[playerId].usedMagicTypesThisTurn;
      if ([...player.usedMagicTypesThisTurn].some(type => !nextUsedTypes.has(type))) return false;
      if (playerId !== activePlayerId && [...nextUsedTypes].some(type => !player.usedMagicTypesThisTurn.has(type))) return false;
    }
  }
  const hasAttached = (card: CardInstance, instanceId: string): boolean =>
    card.attachedInstances.some(attached => attached.instanceId === instanceId || hasAttached(attached, instanceId));
  const attachedToField = (instanceId: string) => incomingOutgoingPlayer.avatarZone.some(avatar => hasAttached(avatar, instanceId));
  const activeInstances = collectPlayerCardInstances(incomingOutgoingPlayer);
  const playedMagicCards: CardInstance[] = [];
  for (const card of outgoingPlayer.hand) {
    if (incomingOutgoingPlayer.hand.some(item => item.instanceId === card.instanceId) || card.card.type !== 'Magic') continue;
    const enteredMagicZone = incomingOutgoingPlayer.magicZone.some(item => item.instanceId === card.instanceId);
    const enteredLandZone = incoming.landMagicZone?.instanceId === card.instanceId;
    const becameAttached = attachedToField(card.instanceId);
    if (!enteredMagicZone && !enteredLandZone && !becameAttached) continue;
    playedMagicCards.push(card);
    const printedType = card.card.subtype ?? 'Normal';
    const treatedAsReact = printedType === 'Normal' && previous.currentPhase === 'BATTLE' && isNormalMagicTreatedAsReact(card.card);
    const effectiveType = treatedAsReact ? 'React' : printedType;
    if (previous.players[activePlayerId].usedMagicTypesThisTurn.has(effectiveType) ||
      !incomingOutgoingPlayer.usedMagicTypesThisTurn.has(effectiveType)) return false;
    const stagedForResolveMagic =
      enteredMagicZone &&
      incoming.reactionWindow?.pendingAction?.type === 'RESOLVE_MAGIC' &&
      incoming.reactionWindow.pendingAction.sourceCard.instanceId === card.instanceId;
    if (printedType === 'Land' && !enteredLandZone && !stagedForResolveMagic) return false;
    if (printedType === 'Modification' && !becameAttached && !stagedForResolveMagic) return false;
    if (printedType !== 'Land' && printedType !== 'Modification' && !enteredMagicZone && !becameAttached) return false;
    if (enteredLandZone && card.card.subtype !== 'Land') return false;
    if (!enteredLandZone && !activeInstances.some(item => item.instanceId === card.instanceId)) return false;
  }
  // Hidden-information guard: a guest may only introduce a private Deck/Hell choice it authored,
  // and a choice over another player's zone must be backed by a Magic card played in this same sync.
  const deckChoicePending = incoming.pendingDeckChoice;
  const hellChoicePending = incoming.pendingHellChoice;
  const modalChoicePending = incoming.pendingModalChoice;
  const topGuessPending = incoming.pendingTopDeckGuess;
  if (deckChoicePending && (deckChoicePending.actorId !== senderPlayerId || deckChoicePending.authorizedViewerId !== senderPlayerId)) return false;
  if (hellChoicePending && (hellChoicePending.actorId !== senderPlayerId || hellChoicePending.authorizedViewerId !== senderPlayerId)) return false;
  const isOpponentHandRevealModal =
    modalChoicePending?.kind === 'OPPONENT_HAND_REVEAL_TO_DECK_TOP' &&
    modalChoicePending.actorId === senderPlayerId &&
    modalChoicePending.playerId !== senderPlayerId &&
    modalChoicePending.authorizedViewerId === modalChoicePending.playerId;
  if (
    modalChoicePending &&
    (
      (!isOpponentHandRevealModal &&
        (modalChoicePending.actorId !== senderPlayerId ||
          modalChoicePending.authorizedViewerId !== senderPlayerId ||
          modalChoicePending.playerId !== senderPlayerId)) ||
      !modalChoicePending.options.some(opt => opt.legal)
    )
  ) return false;
  if (topGuessPending && (topGuessPending.actorId !== senderPlayerId || topGuessPending.casterPlayerId !== senderPlayerId || !Number.isSafeInteger(topGuessPending.expectedRevision) || !Array.isArray(topGuessPending.allowedGuesses) || topGuessPending.allowedGuesses.length === 0)) return false;
  if (incoming.pendingHandReveal &&
    incoming.pendingHandReveal.id !== previous.pendingHandReveal?.id &&
    incoming.pendingHandReveal.viewerId !== senderPlayerId) return false;
  const needsPlayedSource = (deckChoicePending && deckChoicePending.deckOwnerId !== senderPlayerId) ||
    (hellChoicePending && hellChoicePending.playerId !== senderPlayerId);
  if (needsPlayedSource) {
    const hasMagicSource = playedMagicCards.some(card => parseCardText(card.card).clauses.some(clause => clause.effects.some(effect =>
      deckChoicePending
        ? effect.kind === 'search_deck_to_hand' || effect.kind === 'scout_cards'
        : effect.kind === 'recover_from_hell' || effect.kind === 'summon_from_hell'
    )));
    const hasFieldHellSource = !!hellChoicePending &&
      [
        ...incomingOutgoingPlayer.constructZone,
        ...incomingOutgoingPlayer.avatarZone,
        ...incomingOutgoingPlayer.magicZone,
        ...(incoming.landMagicZone && incoming.landMagicZone.controllerId === senderPlayerId ? [incoming.landMagicZone] : [])
      ]
        .some(card => parseCardText(card.card).clauses.some(clause =>
          clause.timing.mode === 'ACTIVATED' &&
          clause.effects.some(effect => effect.kind === 'recover_from_hell' && effect.fromOpponentHell)));
    if (!hasMagicSource && !hasFieldHellSource) return false;
  }
  if (incoming.pendingEndPhaseDiscardPlayerId) {
    const withoutDiscardMetadata = (state: GameState) => Object.fromEntries(Object.entries(state).filter(([key]) =>
      !['pendingEndPhaseDiscardPlayerId', 'pendingEndPhaseDiscardRevision', 'stateRevision'].includes(key)
    ));
    const expectedRevision = (previous.stateRevision ?? 0) + 1;
    if (incoming.pendingEndPhaseDiscardPlayerId !== activePlayerId || previous.currentPhase !== 'END' || incoming.currentPhase !== 'END' ||
      incoming.stateRevision !== expectedRevision || incoming.pendingEndPhaseDiscardRevision !== expectedRevision ||
      JSON.stringify(withoutDiscardMetadata(previous)) !== JSON.stringify(withoutDiscardMetadata(incoming))) return false;
  }
  const endedTurn = incoming.currentTurnPlayerIndex !== previous.currentTurnPlayerIndex || incoming.turnNumber !== previous.turnNumber;
  if (previous.currentPhase === 'END' && endedTurn && outgoingPlayer.hand.length > 7) {
    const removedCards = outgoingPlayer.hand.filter(card => !incomingOutgoingPlayer?.hand.some(next => next.instanceId === card.instanceId));
    const removedIds = removedCards.map(card => card.instanceId);
    const cardsInHell = Object.values(incoming.players).flatMap(player => player.hell);
    if (incomingOutgoingPlayer?.hand.length !== 7 || removedIds.length !== outgoingPlayer.hand.length - 7 || removedCards.some(card =>
      !cardsInHell.some(moved => moved.instanceId === card.instanceId && moved.ownerId === card.ownerId && moved.controllerId === card.controllerId)
    )) return false;
  }
  const firstPlayerFirstTurn = previous.turnNumber === 1 && activePlayerId === previous.playerOrder[0];
  const adMuaRoundOneLock = previous.mode === 'AD_MUA' && previous.turnNumber <= Object.keys(previous.players).length;
  if (previous.currentPhase === 'MAIN' && (firstPlayerFirstTurn || adMuaRoundOneLock) && incoming.currentPhase === 'BATTLE') return false;
  return true;
}

export type RoomMode = 'DUEL' | 'AD_MUA';

export interface PlayerSetup {
  name: string;
  mainDeck: Card[];
  lifeDeck: Card[];
}

export interface ReactionCommand {
  kind: 'PASS' | 'PLAY';
  playerId: string;
  windowId: string;
  expectedRevision?: number;
  commandId?: string;
  cardInstanceId?: string;
  targetInstanceId?: string;
}

export interface EndPhaseDiscardCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
}

export interface ExitPreventionCommand {
  kind: 'USE_EXIT_PREVENTION' | 'DECLINE_EXIT_PREVENTION';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  sourceCardId?: string;
}

export interface DestructionReplacementCommand {
  kind: 'USE_DESTRUCTION_REPLACEMENT' | 'DECLINE_DESTRUCTION_REPLACEMENT';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  substituteInstanceId?: string;
}

export interface DeckChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
  topOrderIds?: string[];
  bottomOrderIds?: string[];
}

export interface HellChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
}

export interface ModalChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedOptionIndex: number;
}

export interface TopDeckGuessCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  declaredGuess: import('./types').TopDeckGuessType;
}

export interface ManualOverrideCommand {
  kind: 'SUBMIT_MANUAL_OVERRIDE' | 'APPROVE_MANUAL_OVERRIDE' | 'REJECT_MANUAL_OVERRIDE';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  action?: ManualOverrideAction;
  /** Phase 8: multi-step queue for one card's effect; applied all-or-nothing after approval. */
  actions?: ManualOverrideAction[];
  context?: ManualOverrideContext;
}

export function isExitPreventionCommandCurrent(
  state: GameState,
  command: ExitPreventionCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingExitPrevention;
  return !!pending && command.playerId === authenticatedPlayerId && command.playerId === pending.preventionPlayerId &&
    command.commandId.length > 0 && command.commandId.length <= 128 && Number.isSafeInteger(command.expectedRevision) &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    (command.kind === 'DECLINE_EXIT_PREVENTION'
      ? !pending.usedActivatedPrevention && command.sourceCardId === undefined
      : command.kind === 'USE_EXIT_PREVENTION' && !pending.usedActivatedPrevention && typeof command.sourceCardId === 'string' && command.sourceCardId.length > 0);
}

export function isDestructionReplacementCommandCurrent(
  state: GameState,
  command: DestructionReplacementCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingDestructionReplacement;
  return !!pending && command.playerId === authenticatedPlayerId && command.playerId === pending.decisionPlayerId &&
    command.commandId.length > 0 && command.commandId.length <= 128 && Number.isSafeInteger(command.expectedRevision) &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    (command.kind === 'DECLINE_DESTRUCTION_REPLACEMENT'
      ? command.substituteInstanceId === undefined
      : command.kind === 'USE_DESTRUCTION_REPLACEMENT' &&
        typeof command.substituteInstanceId === 'string' &&
        pending.candidates.some(c => c.substituteInstanceId === command.substituteInstanceId));
}

export function isEndPhaseDiscardCommandCurrent(
  state: GameState,
  command: EndPhaseDiscardCommand,
  authenticatedPlayerId: string
): boolean {
  const player = state.players[authenticatedPlayerId];
  return !!player && command.playerId === authenticatedPlayerId && command.commandId.length > 0 && command.commandId.length <= 128 &&
    Number.isSafeInteger(command.expectedRevision) && command.expectedRevision === state.stateRevision &&
    state.pendingEndPhaseDiscardRevision === command.expectedRevision &&
    state.pendingEndPhaseDiscardPlayerId === authenticatedPlayerId && state.currentPhase === 'END' &&
    state.playerOrder[state.currentTurnPlayerIndex] === authenticatedPlayerId &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    Array.isArray(command.selectedInstanceIds) && new Set(command.selectedInstanceIds).size === command.selectedInstanceIds.length &&
    command.selectedInstanceIds.every(id => typeof id === 'string' && player.hand.some(card => card.instanceId === id));
}

export function isReactionCommandCurrent(
  state: GameState,
  command: ReactionCommand,
  authenticatedPlayerId: string
): boolean {
  const window = state.reactionWindow;
  return !!window &&
    Number.isInteger(window.revision) &&
    command.playerId === authenticatedPlayerId &&
    command.windowId === window.id &&
    command.expectedRevision === window.revision &&
    window.priorityPlayerId === authenticatedPlayerId &&
    // Phase 9.5 anti-replay: a repeated commandId must never re-queue a card.
    (command.commandId === undefined || !(state.processedCommandIds ?? []).includes(command.commandId));
}

function validCommandMetadata(command: { playerId: string; commandId: string; expectedRevision: number }, authenticatedPlayerId: string, state: GameState): boolean {
  return command.playerId === authenticatedPlayerId &&
    typeof command.commandId === 'string' && command.commandId.length > 0 && command.commandId.length <= 128 &&
    Number.isSafeInteger(command.expectedRevision) && command.expectedRevision === state.stateRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId);
}

function validSelection(selectedInstanceIds: unknown, candidates: string[], minSelect: number, maxSelect: number): boolean {
  return Array.isArray(selectedInstanceIds) &&
    (selectedInstanceIds as unknown[]).every(id => typeof id === 'string' && candidates.includes(id)) &&
    selectedInstanceIds.length >= minSelect && selectedInstanceIds.length <= maxSelect &&
    new Set(selectedInstanceIds).size === selectedInstanceIds.length;
}

/** Authenticates a Deck choice (Scout / Deck search) command against the pending choice revision. */
export function isDeckChoiceCommandCurrent(
  state: GameState,
  command: DeckChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingDeckChoice;
  if (!pending ||
    !validCommandMetadata(command, authenticatedPlayerId, state) ||
    command.expectedRevision !== pending.expectedRevision ||
    command.playerId !== pending.authorizedViewerId) return false;
  const selectablePool = pending.selectableInstanceIds ?? pending.candidateInstanceIds;
  if (!validSelection(command.selectedInstanceIds, selectablePool, pending.minSelect, pending.maxSelect)) return false;
  if (command.topOrderIds !== undefined && (pending.topOrderAllowed !== true ||
    !Array.isArray(command.topOrderIds) || command.topOrderIds.length !== command.selectedInstanceIds.length ||
    new Set(command.topOrderIds).size !== command.topOrderIds.length ||
    command.topOrderIds.some(id => !command.selectedInstanceIds.includes(id)))) return false;
  if (command.bottomOrderIds !== undefined) {
    const unselected = pending.candidateInstanceIds.filter(id => !command.selectedInstanceIds.includes(id));
    if (pending.bottomOrderAllowed !== true ||
      !Array.isArray(command.bottomOrderIds) || command.bottomOrderIds.length !== unselected.length ||
      new Set(command.bottomOrderIds).size !== unselected.length ||
      command.bottomOrderIds.some(id => !unselected.includes(id))) return false;
  }
  return true;
}

/** Authenticates a Hell recovery / summon choice command against the pending choice revision. */
export function isHellChoiceCommandCurrent(
  state: GameState,
  command: HellChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingHellChoice;
  return !!pending &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.authorizedViewerId &&
    validSelection(command.selectedInstanceIds, pending.candidateInstanceIds, pending.minSelect, pending.maxSelect);
}

/** Authenticates a Modal choice ("เลือกปฏิบัติ") command against the pending choice revision. */
export function isModalChoiceCommandCurrent(
  state: GameState,
  command: ModalChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingModalChoice;
  return !!pending &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.authorizedViewerId &&
    Number.isSafeInteger(command.selectedOptionIndex) &&
    pending.options.some(opt => opt.index === command.selectedOptionIndex && opt.legal);
}

/** Authenticates a zero-leak Top-Deck Guess command against the pending choice revision. */
export function isTopDeckGuessCommandCurrent(
  state: GameState,
  command: TopDeckGuessCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingTopDeckGuess;
  return !!pending &&
    !state.winnerId &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.casterPlayerId &&
    pending.allowedGuesses.includes(command.declaredGuess);
}

/** Authenticates a Hybrid manual override submit/approve/reject command. */
export function isManualOverrideCommandCurrent(
  state: GameState,
  command: ManualOverrideCommand,
  authenticatedPlayerId: string
): boolean {
  if (command.playerId !== authenticatedPlayerId ||
    typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
    !Number.isSafeInteger(command.expectedRevision) ||
    (state.processedCommandIds ?? []).includes(command.commandId)) return false;
  if (command.kind === 'SUBMIT_MANUAL_OVERRIDE') {
    const payloadValid = (!!command.action && typeof command.action === 'object') ||
      (Array.isArray(command.actions) && command.actions.length >= 1 && command.actions.length <= 8 &&
        command.actions.every(step => !!step && typeof step === 'object'));
    return !state.pendingManualOverride && !state.pendingDeckChoice && !state.pendingHellChoice && !state.pendingModalChoice && !state.pendingTopDeckGuess &&
      !state.pendingDeckSearchVerification && !state.pendingEndPhaseDiscardPlayerId && !state.pendingExitPrevention && !state.pendingDestructionReplacement &&
      !state.reactionWindow &&
      command.expectedRevision === state.stateRevision &&
      state.playerOrder[state.currentTurnPlayerIndex] === command.playerId &&
      payloadValid;
  }
  const pending = state.pendingManualOverride;
  return (command.kind === 'APPROVE_MANUAL_OVERRIDE' || command.kind === 'REJECT_MANUAL_OVERRIDE') &&
    !!pending &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    command.playerId !== pending.actorId &&
    !pending.approvals.includes(command.playerId) && !pending.rejections.includes(command.playerId) &&
    command.action === undefined && command.actions === undefined;
}

export type NetMessage =
  | { type: 'HELLO'; setup: PlayerSetup }
  | { type: 'ROOM'; mode: RoomMode; capacity: number; names: string[]; ruleMode?: RoomRuleMode }
  | { type: 'REJECT'; reason: string }
  | { type: 'START'; state: GameState; myPlayerId: string }
  | { type: 'SYNC'; state: GameState; winner: string | null; forceResync?: boolean }
  | { type: 'EMOTE'; senderId: string; senderName: string; emoteId: string; text: string; sentAt: number }
  | { type: 'REMATCH_REQUEST'; playerId: string; playerName: string }
  | { type: 'REMATCH_START'; state: GameState }
  | { type: 'REACTION_COMMAND'; command: ReactionCommand }
  | { type: 'END_PHASE_DISCARD'; command: EndPhaseDiscardCommand }
  | { type: 'EXIT_PREVENTION_COMMAND'; command: ExitPreventionCommand }
  | { type: 'DESTRUCTION_REPLACEMENT_COMMAND'; command: DestructionReplacementCommand }
  | { type: 'DECK_CHOICE_COMMAND'; command: DeckChoiceCommand }
  | { type: 'HELL_CHOICE_COMMAND'; command: HellChoiceCommand }
  | { type: 'MODAL_CHOICE_COMMAND'; command: ModalChoiceCommand }
  | { type: 'TOP_DECK_GUESS_COMMAND'; command: TopDeckGuessCommand }
  | { type: 'MANUAL_OVERRIDE_COMMAND'; command: ManualOverrideCommand }
  | { type: 'PING' }
  | { type: 'LEAVE' };

export interface RoomLinkSendOptions {
  excludePlayerId?: string;
}

export interface RoomLink {
  send: (msg: NetMessage, options?: RoomLinkSendOptions) => void;
  /** Messages received before the first subscriber attaches are buffered and replayed. */
  onMessage: (cb: (msg: NetMessage, senderPlayerId?: string) => void) => () => void;
  /** Fires once nobody is connected any more (for a guest: the host is gone). */
  onClose: (cb: () => void) => () => void;
  /** Host only: fires with the player id whenever one guest drops out. */
  onPeerLeft?: (cb: (playerId: string) => void) => () => void;
  close: () => void;
}

export interface MatchSession {
  link: RoomLink;
  role: 'host' | 'guest';
  myPlayerId: string;
  code: string;
  initialState: GameState;
}

export interface RoomHandlers {
  onStatus: (status: string) => void;
  onError: (message: string) => void;
  onReady: (session: MatchSession) => void;
  /** Called with the names of everybody in the room (host first) whenever it changes. */
  onPlayers?: (names: string[], capacity: number) => void;
  /** Host only: called once the room code is registered with the signalling server. */
  onCode?: (code: string) => void;
}

export interface HostController {
  cancel: () => void;
  /** Starts the match with whoever has joined so far. No-op when too few players joined. */
  start: () => void;
}

export interface RoomController {
  cancel: () => void;
}

export const ROOM_LIMITS: Record<RoomMode, { min: number; max: number }> = {
  DUEL: { min: 2, max: 2 },
  AD_MUA: { min: 3, max: 4 }
};

const PEER_PREFIX = 'bot-tcg-talingchan-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CONNECT_TIMEOUT_MS = 20000;
const HEARTBEAT_INTERVAL_MS = 5000;
// Generous so that browsers throttling timers in background tabs are not mistaken for a disconnect.
const HEARTBEAT_TIMEOUT_MS = 45000;

export const HOST_PLAYER_ID = 'player-1';
export const playerIdForSeat = (seat: number) => `player-${seat + 1}`;

// JSON cannot represent Set, but PlayerState.usedMagicTypesThisTurn is one.
export function encodeNetMessage(msg: NetMessage): string {
  return JSON.stringify(msg, (_key, value) =>
    value instanceof Set ? { __set: Array.from(value) } : value
  );
}

/**
 * Phase 9.5: keys that must never appear on a manual override action. They
 * belong to AI AST payloads, which clients may not send over PeerJS.
 */
const FORBIDDEN_ACTION_PAYLOAD_KEYS: readonly string[] = [
  'ast', 'effectAst', 'aiCompiledContinuousEffects', 'clauses', 'effects', 'continuousEffects', 'unsupportedReasons'
];

export function decodeNetMessage(raw: unknown): NetMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const decoded: unknown = JSON.parse(raw, (_key, value) =>
      value && typeof value === 'object' && Array.isArray(value.__set) ? new Set(value.__set) : value
    );
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const message = decoded as Record<string, unknown>;
    if (typeof message.type !== 'string') return null;
    if (message.type === 'REACTION_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (
        (command.kind !== 'PASS' && command.kind !== 'PLAY') ||
        typeof command.playerId !== 'string' ||
        typeof command.windowId !== 'string' ||
        !Number.isSafeInteger(command.expectedRevision) ||
        (command.expectedRevision as number) < 0 ||
        (command.commandId !== undefined && typeof command.commandId !== 'string') ||
        (command.cardInstanceId !== undefined && typeof command.cardInstanceId !== 'string') ||
        (command.targetInstanceId !== undefined && typeof command.targetInstanceId !== 'string') ||
        (command.kind === 'PLAY' && typeof command.cardInstanceId !== 'string')
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'END_PHASE_DISCARD') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 || !Array.isArray(command.selectedInstanceIds) ||
        !command.selectedInstanceIds.every(id => typeof id === 'string') || new Set(command.selectedInstanceIds).size !== command.selectedInstanceIds.length) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'EXIT_PREVENTION_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'USE_EXIT_PREVENTION' && command.kind !== 'DECLINE_EXIT_PREVENTION') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.sourceCardId !== undefined && typeof command.sourceCardId !== 'string') ||
        (command.kind === 'USE_EXIT_PREVENTION' && (typeof command.sourceCardId !== 'string' || command.sourceCardId.length === 0)) ||
        (command.kind === 'DECLINE_EXIT_PREVENTION' && command.sourceCardId !== undefined)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'DESTRUCTION_REPLACEMENT_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'USE_DESTRUCTION_REPLACEMENT' && command.kind !== 'DECLINE_DESTRUCTION_REPLACEMENT') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.substituteInstanceId !== undefined && typeof command.substituteInstanceId !== 'string') ||
        (command.kind === 'USE_DESTRUCTION_REPLACEMENT' && (typeof command.substituteInstanceId !== 'string' || command.substituteInstanceId.length === 0)) ||
        (command.kind === 'DECLINE_DESTRUCTION_REPLACEMENT' && command.substituteInstanceId !== undefined)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'DECK_CHOICE_COMMAND' || message.type === 'HELL_CHOICE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !Array.isArray(command.selectedInstanceIds) || !command.selectedInstanceIds.every(id => typeof id === 'string') ||
        new Set(command.selectedInstanceIds).size !== command.selectedInstanceIds.length ||
        (command.topOrderIds !== undefined && (!Array.isArray(command.topOrderIds) || !command.topOrderIds.every(id => typeof id === 'string'))) ||
        (command.bottomOrderIds !== undefined && (!Array.isArray(command.bottomOrderIds) || !command.bottomOrderIds.every(id => typeof id === 'string')))) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'MODAL_CHOICE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !Number.isSafeInteger(command.selectedOptionIndex) || (command.selectedOptionIndex as number) < 0) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'TOP_DECK_GUESS_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !['Avatar', 'Magic', 'Construct'].includes(command.declaredGuess as string)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'MANUAL_OVERRIDE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'SUBMIT_MANUAL_OVERRIDE' && command.kind !== 'APPROVE_MANUAL_OVERRIDE' && command.kind !== 'REJECT_MANUAL_OVERRIDE') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.action !== undefined && (typeof command.action !== 'object' || command.action === null || Array.isArray(command.action))) ||
        (command.actions !== undefined && (!Array.isArray(command.actions) || command.actions.some(step =>
          typeof step !== 'object' || step === null || Array.isArray(step) || typeof (step as { kind?: unknown }).kind !== 'string'))) ||
        (command.context !== undefined && (typeof command.context !== 'object' || command.context === null || Array.isArray(command.context))) ||
        (command.kind !== 'SUBMIT_MANUAL_OVERRIDE' && (command.action !== undefined || command.actions !== undefined))) return null;
      // Phase 9.5: zero client-trusted ASTs. Manual override commands carry
      // player INTENT only — any smuggled AI AST / effect payload key is
      // rejected at the transport boundary before the engine ever sees it.
      const smugglesAstPayload = (action: unknown): boolean => FORBIDDEN_ACTION_PAYLOAD_KEYS.some(key =>
        key in (action as Record<string, unknown>));
      if (command.action !== undefined && smugglesAstPayload(command.action)) return null;
      if (command.actions !== undefined && (command.actions as unknown[]).some(smugglesAstPayload)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'EMOTE') {
      if (
        typeof message.senderId !== 'string' || message.senderId.length === 0 || message.senderId.length > 80 ||
        typeof message.senderName !== 'string' || message.senderName.length > 120 ||
        typeof message.emoteId !== 'string' || message.emoteId.length > 40 ||
        typeof message.text !== 'string' || message.text.length === 0 || message.text.length > 120 ||
        typeof message.sentAt !== 'number' || !Number.isFinite(message.sentAt)
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REMATCH_REQUEST') {
      if (
        typeof message.playerId !== 'string' || message.playerId.length === 0 || message.playerId.length > 80 ||
        typeof message.playerName !== 'string' || message.playerName.length > 120
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REMATCH_START') {
      if (!message.state || typeof message.state !== 'object' || Array.isArray(message.state)) return null;
      return decoded as NetMessage;
    }
    const knownTypes = ['HELLO', 'ROOM', 'REJECT', 'START', 'SYNC', 'PING', 'LEAVE'];
    if (!knownTypes.includes(message.type)) return null;
    return decoded as NetMessage;
  } catch {
    return null;
  }
}

export function generateRoomCode(): string {
  let suffix = '';
  for (let i = 0; i < 5; i++) {
    suffix += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return `BOT-${suffix}`;
}

export function normalizeRoomCode(code: string): string {
  return code.trim().toUpperCase();
}

export function parseRoomCodeFromSearch(search: string): string {
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('room');
    if (!raw) return '';
    const normalized = normalizeRoomCode(raw);
    return /^BOT-[A-Z0-9]{4,8}$/.test(normalized) ? normalized : '';
  } catch {
    return '';
  }
}

export function buildRoomInviteUrl(code: string, origin?: string): string {
  const normalized = normalizeRoomCode(code);
  const baseOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  return `${baseOrigin}/?room=${encodeURIComponent(normalized)}`;
}

function peerIdFor(code: string): string {
  return `${PEER_PREFIX}${normalizeRoomCode(code).toLowerCase()}`;
}

interface DataConnectionLike {
  open: boolean;
  send: (data: unknown) => void;
  close: () => void;
  on: (event: string, cb: (...args: any[]) => void) => void;
}

/**
 * 'pass'     - not a handshake message, deliver it to subscribers.
 * 'consumed' - handshake message handled, keep the handshake handler installed.
 * 'done'     - handshake message handled, remove the handshake handler.
 */
type HandshakeResult = 'pass' | 'consumed' | 'done';

function createLink(
  conn: DataConnectionLike,
  handshake?: (msg: NetMessage) => HandshakeResult,
  transformOutgoing?: (msg: NetMessage) => NetMessage
): RoomLink {
  const messageListeners = new Set<(msg: NetMessage, senderPlayerId?: string) => void>();
  const closeListeners = new Set<() => void>();
  const buffer: NetMessage[] = [];
  let closed = false;
  let lastSeen = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const dispatch = (msg: NetMessage) => {
    if (messageListeners.size === 0) {
      buffer.push(msg);
      return;
    }
    messageListeners.forEach(cb => cb(msg));
  };

  const notifyClosed = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    closeListeners.forEach(cb => cb());
  };

  const startHeartbeat = () => {
    if (heartbeat) return;
    lastSeen = Date.now();
    heartbeat = setInterval(() => {
      if (Date.now() - lastSeen > HEARTBEAT_TIMEOUT_MS) {
        notifyClosed();
        return;
      }
      if (conn.open) conn.send(encodeNetMessage({ type: 'PING' }));
    }, HEARTBEAT_INTERVAL_MS);
  };

  conn.on('data', (raw: unknown) => {
    lastSeen = Date.now();
    const msg = decodeNetMessage(raw);
    if (!msg || msg.type === 'PING') return;
    if (msg.type === 'LEAVE') {
      notifyClosed();
      return;
    }
    if (handshake) {
      const result = handshake(msg);
      if (result !== 'pass') {
        startHeartbeat();
        if (result === 'done') handshake = undefined;
        return;
      }
    }
    dispatch(msg);
  });

  conn.on('close', notifyClosed);
  conn.on('error', notifyClosed);

  if (!handshake) startHeartbeat();

  return {
    send: msg => {
      if (closed || !conn.open) return;
      conn.send(encodeNetMessage(transformOutgoing ? transformOutgoing(msg) : msg));
    },
    onMessage: cb => {
      messageListeners.add(cb);
      if (buffer.length > 0) {
        const pending = buffer.splice(0, buffer.length);
        pending.forEach(message => cb(message));
      }
      return () => messageListeners.delete(cb);
    },
    onClose: cb => {
      closeListeners.add(cb);
      if (closed) cb();
      return () => closeListeners.delete(cb);
    },
    close: () => {
      if (!closed && conn.open) {
        try {
          conn.send(encodeNetMessage({ type: 'LEAVE' }));
        } catch {}
      }
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      try {
        conn.close();
      } catch {}
    }
  };
}

interface GuestEntry {
  playerId: string;
  conn: DataConnectionLike;
  link: RoomLink;
  setup: PlayerSetup | null;
}

/** Star topology: the host owns every connection and relays guest updates to the other guests. */
function createHostLink(guests: GuestEntry[]): RoomLink {
  const messageListeners = new Set<(msg: NetMessage, senderPlayerId?: string) => void>();
  const closeListeners = new Set<() => void>();
  const peerLeftListeners = new Set<(playerId: string) => void>();
  const buffer: Array<{ message: NetMessage; senderPlayerId: string }> = [];
  const openGuests = new Set(guests.map(guest => guest.playerId));
  let allClosed = false;

  guests.forEach(guest => {
    guest.link.onMessage(msg => {
      const hostView = msg;
      if (messageListeners.size === 0) {
        buffer.push({ message: hostView, senderPlayerId: guest.playerId });
        return;
      }
      messageListeners.forEach(callback => callback(hostView, guest.playerId));
    });

    guest.link.onClose(() => {
      openGuests.delete(guest.playerId);
      peerLeftListeners.forEach(callback => callback(guest.playerId));
      if (openGuests.size === 0 && !allClosed) {
        allClosed = true;
        closeListeners.forEach(callback => callback());
      }
    });
  });

  return {
    send: (msg, options) => guests.forEach(guest => {
      if (options?.excludePlayerId && guest.playerId === options.excludePlayerId) return;
      const viewerMessage = msg.type === 'SYNC' || msg.type === 'REMATCH_START'
        ? { ...msg, state: redactLifeCardsForViewer(msg.state, guest.playerId) }
        : msg;
      guest.link.send(viewerMessage);
    }),
    onMessage: callback => {
      messageListeners.add(callback);
      if (buffer.length > 0) {
        const pending = buffer.splice(0, buffer.length);
        pending.forEach(({ message, senderPlayerId }) => callback(message, senderPlayerId));
      }
      return () => messageListeners.delete(callback);
    },
    onClose: callback => {
      closeListeners.add(callback);
      if (allClosed) callback();
      return () => closeListeners.delete(callback);
    },
    onPeerLeft: callback => {
      peerLeftListeners.add(callback);
      return () => peerLeftListeners.delete(callback);
    },
    close: () => guests.forEach(guest => guest.link.close())
  };
}

export interface HostRoomOptions {
  /** Phase 5 room rule mode; defaults to HYBRID so all 1,833 cards stay playable. */
  ruleMode?: RoomRuleMode;
}

export function hostRoom(
  mode: RoomMode,
  local: PlayerSetup,
  buildState: (setups: PlayerSetup[]) => GameState,
  handlers: RoomHandlers,
  options: HostRoomOptions = {}
): HostController {
  const { min, max } = ROOM_LIMITS[mode];
  const ruleMode: RoomRuleMode = options.ruleMode ?? 'HYBRID';
  let cancelled = false;
  let started = false;
  let peer: any = null;
  let roomCode = '';
  const guests: GuestEntry[] = [];

  const joinedGuests = () => guests.filter(g => g.setup);
  const names = () => [local.name, ...joinedGuests().map(g => g.setup!.name)];

  const publishRoster = () => {
    const roster = names();
    handlers.onPlayers?.(roster, max);
    joinedGuests().forEach(g => g.link.send({ type: 'ROOM', mode, capacity: max, names: roster, ruleMode }));
    if (roster.length < min) {
      handlers.onStatus(`รอเพื่อนเข้าห้อง... (${roster.length}/${max})`);
    } else {
      handlers.onStatus(
        mode === 'DUEL' ? 'เพื่อนเข้าห้องแล้ว' : `ผู้เล่นครบขั้นต่ำแล้ว (${roster.length}/${max}) กดเริ่มเกมได้เลย`
      );
    }
  };

  const startMatch = () => {
    const ready = joinedGuests();
    if (started || cancelled || ready.length + 1 < min) return;
    started = true;

    const setups = [local, ...ready.map(g => g.setup!)];
    const initialState: GameState = { ...buildState(setups), ruleMode };
    ready.forEach((guest, index) => {
      guest.playerId = playerIdForSeat(index + 1);
    });
    ready.forEach(guest => {
      guest.link.send({
        type: 'START',
        state: redactLifeCardsForViewer(initialState, guest.playerId),
        myPlayerId: guest.playerId
      });
    });

    // Anybody who connected but never said hello is not part of the match.
    guests.filter(g => !g.setup).forEach(g => g.link.close());

    handlers.onReady({
      link: createHostLink(ready),
      role: 'host',
      myPlayerId: HOST_PLAYER_ID,
      code: roomCode,
      initialState
    });
  };

  const begin = async (attempt: number) => {
    const { Peer } = await import('peerjs');
    if (cancelled) return;

    const code = generateRoomCode();
    peer = new Peer(peerIdFor(code));

    peer.on('open', () => {
      if (cancelled) return;
      roomCode = code;
      handlers.onCode?.(code);
      publishRoster();
    });

    peer.on('connection', (conn: DataConnectionLike) => {
      const reject = (reason: string) => {
        conn.on('open', () => {
          conn.send(encodeNetMessage({ type: 'REJECT', reason }));
          setTimeout(() => conn.close(), 500);
        });
      };
      if (started) return reject('เกมในห้องนี้เริ่มไปแล้ว');
      if (guests.length >= max - 1) return reject('ห้องเต็มแล้ว');

      const entry: GuestEntry = {
        playerId: playerIdForSeat(guests.length + 1),
        conn,
        setup: null,
        link: createLink(conn, msg => {
          if (msg.type !== 'HELLO' || started) return 'pass';
          if (ruleMode === 'AUTO_STRICT') {
            const offender = deckViolatesAutoStrict(msg.setup.mainDeck);
            if (offender) {
              reject(`โหมด Auto-Strict รองรับเฉพาะการ์ดที่ระบบเล่นได้อัตโนมัติ — เด็คของคุณมี "${offender.name}" ที่ยังไม่รองรับ`);
              return 'consumed';
            }
          }
          entry.setup = msg.setup;
          publishRoster();
          if (mode === 'DUEL') startMatch();
          return 'consumed';
        })
      };
      guests.push(entry);
      handlers.onStatus('เพื่อนกำลังเชื่อมต่อ...');

      entry.link.onClose(() => {
        if (started) return;
        const index = guests.indexOf(entry);
        if (index !== -1) guests.splice(index, 1);
        if (!cancelled) publishRoster();
      });
    });

    peer.on('error', (err: { type?: string; message?: string }) => {
      if (cancelled || started) return;
      if (err.type === 'unavailable-id' && attempt < 5) {
        peer.destroy();
        begin(attempt + 1);
        return;
      }
      handlers.onError(
        err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error'
          ? 'เชื่อมต่อเซิร์ฟเวอร์จับคู่ไม่ได้ ลองใหม่อีกครั้ง'
          : `สร้างห้องไม่สำเร็จ (${err.type ?? 'unknown'})`
      );
    });
  };

  begin(0).catch(() => handlers.onError('โหลดระบบเชื่อมต่อไม่สำเร็จ'));

  return {
    start: startMatch,
    cancel: () => {
      cancelled = true;
      if (!started) {
        guests.forEach(g => g.link.close());
        try {
          peer?.destroy();
        } catch {}
      }
    }
  };
}

export function joinRoom(
  rawCode: string,
  local: PlayerSetup,
  handlers: RoomHandlers
): RoomController {
  const code = normalizeRoomCode(rawCode);
  let cancelled = false;
  let peer: any = null;
  let link: RoomLink | null = null;
  let matched = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;

  const fail = (message: string) => {
    if (cancelled || matched) return;
    if (timeout) clearTimeout(timeout);
    handlers.onError(message);
    link?.close();
    try {
      peer?.destroy();
    } catch {}
  };

  (async () => {
    const { Peer } = await import('peerjs');
    if (cancelled) return;
    handlers.onStatus('กำลังค้นหาห้อง...');
    peer = new Peer();

    timeout = setTimeout(() => fail('เชื่อมต่อห้องไม่สำเร็จ (หมดเวลา) ตรวจสอบรหัสห้องแล้วลองใหม่'), CONNECT_TIMEOUT_MS);

    peer.on('error', (err: { type?: string }) => {
      if (err.type === 'peer-unavailable') {
        fail(`ไม่พบห้อง ${code} — ตรวจสอบรหัส หรือให้โฮสต์สร้างห้องก่อน`);
      } else {
        fail(`เชื่อมต่อไม่สำเร็จ (${err.type ?? 'unknown'})`);
      }
    });

    peer.on('open', () => {
      if (cancelled) return;
      const conn: DataConnectionLike = peer.connect(peerIdFor(code), { reliable: true });

      link = createLink(conn, msg => {
        if (msg.type === 'REJECT') {
          fail(msg.reason);
          return 'consumed';
        }
        if (msg.type === 'ROOM') {
          // Connected: from here the host decides when the match begins, so stop the connect timeout.
          if (timeout) clearTimeout(timeout);
          handlers.onPlayers?.(msg.names, msg.capacity);
          handlers.onStatus(
            msg.mode === 'DUEL'
              ? 'เข้าห้องแล้ว กำลังเริ่มเกม...'
              : `เข้าห้องแล้ว รอโฮสต์กดเริ่มเกม (${msg.names.length}/${msg.capacity})`
          );
          return 'consumed';
        }
        if (msg.type === 'START') {
          matched = true;
          if (timeout) clearTimeout(timeout);
          handlers.onReady({
            link: link!,
            role: 'guest',
            myPlayerId: msg.myPlayerId,
            code,
            initialState: restoreOwnLifeCardsFromSetup(msg.state, local, msg.myPlayerId)
          });
          return 'done';
        }
        return 'pass';
      });

      link.onClose(() => fail('การเชื่อมต่อกับห้องถูกตัด'));

      conn.on('open', () => {
        handlers.onStatus('พบห้องแล้ว กำลังเข้าร่วม...');
        conn.send(encodeNetMessage({ type: 'HELLO', setup: redactLifeCardsInSetup(local) }));
      });
    });
  })().catch(() => fail('โหลดระบบเชื่อมต่อไม่สำเร็จ'));

  return {
    cancel: () => {
      cancelled = true;
      if (timeout) clearTimeout(timeout);
      if (!matched) {
        link?.close();
        try {
          peer?.destroy();
        } catch {}
      }
    }
  };
}
