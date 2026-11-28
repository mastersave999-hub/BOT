import { Card, CardInstance, GameState, PlayerState } from './types';

/**
 * Local (offline) match initialization shared by Quick Match and the AI opponent.
 *
 * Rule Book 3.2 "Game Set up" (p.19): shuffle the Main Deck, deal 5 cards as the
 * opening hand, and shuffle the 5 LIFE Cards face-down into the LIFE Card Zone.
 * Every player starts with empty field zones — no Avatar is ever pre-spawned —
 * and the card distribution must conserve every instance exactly once.
 *
 * Ad-Mua (PR1): the same setup generalizes to 3-4 seats; DUEL stays exactly 2.
 */

export function createCardInstance(card: Card, ownerId: string, instanceId: string, isFaceUp = true): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp,
    attachedInstances: [],
    layerModifiers: []
  };
}

export function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export interface LocalMatchSide {
  name: string;
  mainDeck: Card[];
  lifeDeck: Card[];
  /** Opponent hands are dealt face-down so the local player cannot read them. */
  hideHand?: boolean;
}

function createLocalPlayer(
  playerId: string,
  seat: number,
  side: LocalMatchSide,
  prefix: string
): PlayerState {
  const main = shuffled(side.mainDeck);
  const life = shuffled(side.lifeDeck);
  return {
    id: playerId,
    name: side.name,
    seat,
    deck: main.slice(5).map((card, index) => createCardInstance(card, playerId, `${prefix}-deck-${index}`, false)),
    hand: main.slice(0, 5).map((card, index) => createCardInstance(card, playerId, `${prefix}-hand-${index}`, !side.hideHand)),
    lifeDeck: life.map((card, index) => createCardInstance(card, playerId, `${prefix}-life-${index}`, false)),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

export function createLocalMatchState(
  mode: 'DUEL' | 'AD_MUA',
  sides: LocalMatchSide[],
  welcomeDescription?: string
): GameState {
  if (mode === 'DUEL' && sides.length !== 2) {
    throw new Error('DUEL mode requires exactly 2 sides');
  }
  if (mode === 'AD_MUA' && (sides.length < 3 || sides.length > 4)) {
    throw new Error('AD_MUA mode requires 3 or 4 sides');
  }
  const playerIds = sides.map((_, index) => `player-${index + 1}`);
  const players = Object.fromEntries(sides.map((side, index) => [
    playerIds[index],
    createLocalPlayer(playerIds[index], index, side, `p${index + 1}`)
  ])) as Record<string, PlayerState>;
  return {
    id: `match-${Date.now()}`,
    mode,
    playerOrder: playerIds,
    currentTurnPlayerIndex: 0,
    currentPhase: 'DRAW',
    turnNumber: 1,
    roundNumber: 1,
    // The first player in turn order opens every round; roundNumber increments
    // when the End Phase rotation returns to them (see finishEndPhaseTurn).
    roundStartPlayerId: playerIds[0],
    // Rule Book 3.2 Game Setup step 3 (p.19): the opening-hand Mulligan gate
    // opens for the first player in turn order before the Turn 1 Draw Phase.
    pendingMulliganPlayerId: playerIds[0],
    mulliganCompletedPlayerIds: [],
    landMagicZone: null,
    players,
    eventLog: [
      {
        timestamp: Date.now(),
        type: 'GAME_STARTED',
        description: welcomeDescription ?? `ยินดีต้อนรับสู่ Battle of Talingchan Online (${mode} Mode)! เริ่มเกมรอบแรก`,
        actorId: 'system'
      }
    ]
  };
}
