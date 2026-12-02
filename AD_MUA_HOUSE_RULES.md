# Ad-Mua (อัดมั่ว) House Rules — PR1 Engine Lock

Ad-Mua is the 3–4 player free-for-all mode of Battle of Talingchan Online.
This document records the four house rules locked in by PR1
(`v0/feat-ad-mua-pr1-engine-and-multi-ai`) and where each one lives in the
engine. PR2 (LLM brain) and PR3 (UI polish) build on top of these invariants —
do not change them without updating this file and the tests in
`tests/adMuaPr1EngineAndMultiAi.test.ts`.

## Rule 1 — Global Round 1: no Battle Phase / no attacks

No player may enter Battle Phase or declare an attack until **every** player
has taken their first turn (the last player of Round 1 has finished their turn,
so attacks unlock starting Round 2 / `turnNumber > seatCount`).

- Engine: `isAdMuaFirstRoundAttackLocked` in `src/engine/turnEngine.ts` returns
  `true` while `state.mode === 'AD_MUA' && state.turnNumber <= seatCount`.
  - `nextPhaseAfterMain` skips `BATTLE` straight to `END` during Global Round 1.
  - `deriveLegalAvatarActions`, `canDeclareAttack`, and `declareAttack` reject
    attacks during Global Round 1.
  - `isLegalGameStateSync` rejects `MAIN -> BATTLE` transitions during Global
    Round 1 over PeerJS.
- `seatCount` is the **original** seat count (`Object.keys(state.players).length`),
  not the surviving `playerOrder.length`, so a Round-1 elimination cannot
  release the lock early.
- UI: `Playmat.tsx` derives `isAttackLockedInFirstRound` from
  `isAdMuaFirstRoundAttackLocked(gameState)`.

## Rule 2 — Elimination removes the player and all of their cards

When a player loses (deck-out or LIFE gone), they are eliminated immediately:
every card they own leaves the game (moved to `removedFromGame`), their zones
are cleared, and the turn order closes up around them.

- Engine: `eliminatePlayer` in `src/engine/turnEngine.ts`.
- Bookkeeping written onto `GameState`:
  - `eliminatedPlayerIds: string[]` — elimination order.
  - `eliminations: Array<{ playerId, roundNumber, reason }>` — history for the
    event feed and UI.
  - `roundStartPlayerId` is reassigned to the next surviving player when the
    round starter is eliminated.
- The last surviving player is reported as the winner (`winnerId`).

## Rule 3 — Turn order skips eliminated players

The clockwise turn order is `playerOrder` with eliminated ids removed.
`eliminatePlayer` keeps the active player stable when a earlier seat is
eliminated and advances to the next surviving player when the active player
themselves is eliminated (their turn ends, the next player starts a new turn).

## Rule 4 — Combat loss = elimination; match continues to one survivor

In Ad-Mua, losing all LIFE does **not** end the match. The loser is eliminated
(Rule 2) and play continues until only one player remains.

- Engine: `detectCombatLoss` in `src/engine/ai/aiDriver.ts` routes every
  "X has lost the game" combat event through `eliminatePlayer` in AD_MUA mode
  and only reports a `winnerId` when one survivor remains.
- DUEL keeps the old behavior: the first loss ends the match immediately.
- The human paths in `Playmat.tsx` (LIFE attack, deck-out on Draw Phase) and
  the disconnect handler already route through `eliminatePlayer`.

## Round counter

`roundNumber` increments when the End Phase rotation returns to the player who
opened the round (`roundStartPlayerId`, set at match creation and maintained by
`eliminatePlayer`). A `ROUND_STARTED` event is appended to the event log.

## Local multi-AI

Offline Ad-Mua matches seat the local player against 2–3 AI opponents, each
with its own shuffled 50-card sample deck. `Playmat.tsx` runs a scheduler that
picks whichever AI seat owns the next decision (turn, opening Mulligan, pending
Deck/Hell choice, or reaction priority) and applies exactly one engine-driven
step per tick. The Gemini brain route (`/api/ai/decide`) receives every
surviving opponent as a redacted `opponents[]` array, ordered clockwise from
the acting AI; hidden hands, deck order and face-down LIFE cards are never
included.
