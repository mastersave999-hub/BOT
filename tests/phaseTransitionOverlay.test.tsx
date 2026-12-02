import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_PHASE_ORDER,
  PHASE_OVERLAY_DURATION_MS,
  PHASE_VISUAL_SPECS,
  PhaseTransitionOverlay,
  buildPhaseTransitionKey
} from '../src/components/game/PhaseTransitionOverlay';
import { decodeNetMessage, encodeNetMessage } from '../src/engine/multiplayer';
import { transitionGamePhase } from '../src/engine/turnEngine';
import type { GameState, Phase } from '../src/engine/types';

function makeMinimalState(phase: Phase = 'DRAW', turnNumber = 1, currentTurnPlayerIndex = 0): GameState {
  const makePlayer = (id: string, name: string, seat: number) => ({
    id,
    name,
    seat,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set<never>()
  });

  return {
    id: 'phase-overlay-match',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex,
    currentPhase: phase,
    turnNumber,
    roundNumber: 1,
    players: {
      p1: makePlayer('p1', 'ผู้เล่นหนึ่ง', 0),
      p2: makePlayer('p2', 'ผู้เล่นสอง', 1)
    },
    landMagicZone: null,
    eventLog: []
  };
}

describe('Cinematic Phase Transition Overlay (Rulebook 3.2)', () => {
  it('uses strictly the 4 official Battle of Talingchan phases in Rulebook 3.2 order', () => {
    expect(OFFICIAL_PHASE_ORDER).toEqual(['DRAW', 'MAIN', 'BATTLE', 'END']);
    expect(Object.keys(PHASE_VISUAL_SPECS)).toEqual(['DRAW', 'MAIN', 'BATTLE', 'END']);
    expect(PHASE_OVERLAY_DURATION_MS).toBeGreaterThanOrEqual(1500);
    expect(PHASE_OVERLAY_DURATION_MS).toBeLessThanOrEqual(2500);
  });

  it('deduplicates re-renders and changes key only when phase, turn, seat, or match actually changes', () => {
    const base = makeMinimalState('MAIN', 2, 0);
    const sameRefDiffLog = { ...base, eventLog: [{ id: '1', timestamp: 1, type: 'INFO', description: 're-render' }] };
    expect(buildPhaseTransitionKey(base)).toBe(buildPhaseTransitionKey(sameRefDiffLog));

    const battle = makeMinimalState('BATTLE', 2, 0);
    expect(buildPhaseTransitionKey(battle)).not.toBe(buildPhaseTransitionKey(base));

    const nextTurn = makeMinimalState('DRAW', 3, 1);
    expect(buildPhaseTransitionKey(nextTurn)).not.toBe(buildPhaseTransitionKey(battle));
  });

  it('renders nothing when transition is null', () => {
    const html = renderToStaticMarkup(<PhaseTransitionOverlay transition={null} />);
    expect(html).toBe('');
  });

  it('renders non-blocking cinematic callout for every official phase with player & turn metadata', () => {
    for (const phase of OFFICIAL_PHASE_ORDER) {
      const html = renderToStaticMarkup(
        <PhaseTransitionOverlay
          transition={{
            key: `m:2:0:${phase}`,
            phase,
            playerId: 'p1',
            playerName: 'แชมป์ตลิ่งชัน',
            isMyTurn: phase !== 'END',
            turnNumber: 2,
            roundNumber: 1
          }}
        />
      );
      expect(html).toContain('pointer-events-none');
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain(PHASE_VISUAL_SPECS[phase].englishTitle);
      expect(html).toContain(PHASE_VISUAL_SPECS[phase].thaiSubtitle);
      expect(html).toContain('แชมป์ตลิ่งชัน');
      expect(html).toContain('เทิร์น 2 · รอบ 1');
      expect(html).toContain(phase !== 'END' ? 'เทิร์นของคุณ' : 'เทิร์นของ แชมป์ตลิ่งชัน');
    }
  });

  it('stays synchronized across Multiplayer state wire sync without mutating GameState', () => {
    const hostMain = makeMinimalState('MAIN', 2, 0);
    const hostBattle = transitionGamePhase(hostMain, 'p1', 'BATTLE');
    expect(hostBattle.currentPhase).toBe('BATTLE');

    const wire = encodeNetMessage({ type: 'SYNC', state: hostBattle, winner: null });
    const decoded = decodeNetMessage(wire);
    expect(decoded?.type).toBe('SYNC');
    if (!decoded || decoded.type !== 'SYNC') return;

    expect(buildPhaseTransitionKey(decoded.state)).toBe(buildPhaseTransitionKey(hostBattle));
    expect(buildPhaseTransitionKey(decoded.state)).not.toBe(buildPhaseTransitionKey(hostMain));
  });
});
