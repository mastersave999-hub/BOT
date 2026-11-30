import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import {
  approveManualOverride,
  autoApproveManualOverride,
  beginManualOverride,
  beginManualOverrideQueue,
  describeManualOverrideAction,
} from '../src/engine/hybridMode';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

function instance(instanceId: string, playerId: string, card: Card, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId: playerId,
    originalOwnerId: playerId,
    controllerId: playerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makePlayer(id: string, seat: number, base: Card): PlayerState {
  const player: PlayerState = {
    id,
    name: id,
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
    usedMagicTypesThisTurn: new Set()
  };
  player.avatarZone.push(instance(`${id}-avatar-0`, id, { ...base, type: 'Avatar', name: `${id} Avatar`, power: 3 }));
  return player;
}

function makeState(): GameState {
  const base = catalog[0];
  return {
    id: 'manual-keyword-status',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    landMagicZone: null,
    players: { p1: makePlayer('p1', 0, base), p2: makePlayer('p2', 1, base) },
    stateRevision: 0,
    eventLog: []
  };
}

describe('manual keyword status overrides', () => {
  it('grants a permanent combat keyword that the engine honours immediately', () => {
    const state = makeState();
    const avatar = state.players.p1.avatarZone[0];
    expect(avatarHasKeyword(avatar, 'เตะไข่', state.turnNumber)).toBe(false);
    const begun = beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: avatar.instanceId, keyword: 'เตะไข่', duration: 'PERMANENT' }, undefined, 'kw-1');
    expect(begun.ok).toBe(true);
    const applied = autoApproveManualOverride(begun.state);
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);
    const granted = applied.state.players.p1.avatarZone[0];
    expect(avatarHasKeyword(granted, 'เตะไข่', applied.state.turnNumber)).toBe(true);
    expect(applied.state.eventLog.some(entry => entry.description.includes('เพิ่มสถานะ "เตะไข่"'))).toBe(true);
  });

  it('expires an END_OF_TURN grant at the end of the granting turn', () => {
    const state = makeState();
    const avatar = state.players.p1.avatarZone[0];
    const begun = beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: avatar.instanceId, keyword: 'ลูกฮึด', duration: 'END_OF_TURN' }, undefined, 'kw-2');
    expect(begun.ok).toBe(true);
    const applied = autoApproveManualOverride(begun.state);
    expect(applied.ok).toBe(true);
    expect(avatarHasKeyword(applied.state.players.p1.avatarZone[0], 'ลูกฮึด', applied.state.turnNumber)).toBe(true);
    // The grant is stamped with the current turn number, so the End Phase sweep
    // (expiresAtTurnNumber <= turnNumber) removes it once that turn closes.
    expect(applied.state.players.p1.avatarZone[0].keywordGrants?.[0].expiresAtTurnNumber).toBe(applied.state.turnNumber);
  });

  it('removes a granted keyword but never the printed keyword', () => {
    const state = makeState();
    const printed: Card = { ...catalog[0], type: 'Avatar', name: 'Printed Egg Kicker', power: 3, mainEffect: 'เตะไข่' };
    state.players.p1.avatarZone[0] = instance('p1-avatar-printed', 'p1', printed);
    const avatar = state.players.p1.avatarZone[0];
    const granted = beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: avatar.instanceId, keyword: 'สามัคคี', duration: 'PERMANENT' }, undefined, 'kw-3');
    expect(granted.ok).toBe(true);
    const applied = autoApproveManualOverride(granted.state);
    expect(applied.ok).toBe(true);
    expect(avatarHasKeyword(applied.state.players.p1.avatarZone[0], 'สามัคคี', applied.state.turnNumber)).toBe(true);
    const removed = beginManualOverride(applied.state, 'p1', { kind: 'MANUAL_REMOVE_KEYWORD', instanceId: avatar.instanceId, keyword: 'สามัคคี' }, undefined, 'kw-4');
    expect(removed.ok).toBe(true);
    const appliedRemoval = autoApproveManualOverride(removed.state);
    expect(appliedRemoval.ok).toBe(true);
    const finalAvatar = appliedRemoval.state.players.p1.avatarZone[0];
    expect(avatarHasKeyword(finalAvatar, 'สามัคคี', appliedRemoval.state.turnNumber)).toBe(false);
    // The printed keyword on the card text is untouched by the removal.
    expect(avatarHasKeyword(finalAvatar, 'เตะไข่', appliedRemoval.state.turnNumber)).toBe(true);
  });

  it('rejects keyword steps that do not target a field Avatar', () => {
    const state = makeState();
    expect(beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: 'missing', keyword: 'เตะไข่', duration: 'PERMANENT' }, undefined, 'kw-bad-1').ok).toBe(false);
    expect(beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: 'p1-avatar-0', keyword: '   ', duration: 'PERMANENT' }, undefined, 'kw-bad-2').ok).toBe(false);
    expect(beginManualOverride(state, 'p1', { kind: 'MANUAL_GRANT_KEYWORD', instanceId: 'p1-avatar-0', keyword: 'เตะไข่', duration: 'FOREVER' as 'PERMANENT' }, undefined, 'kw-bad-3').ok).toBe(false);
  });

  it('describes keyword steps in Thai for the approval banner', () => {
    const state = makeState();
    const description = describeManualOverrideAction(state, { kind: 'MANUAL_GRANT_KEYWORD', instanceId: 'p1-avatar-0', keyword: 'สามัคคี', duration: 'END_OF_TURN' });
    expect(description).toContain('สามัคคี');
    expect(description).toContain('จนจบเทิร์น');
  });

  it('stages an override while a reaction window is open and during the opponent turn', () => {
    const state = makeState();
    const avatar = state.players.p1.avatarZone[0];
    const withWindow: GameState = {
      ...state,
      currentTurnPlayerIndex: 1,
      reactionWindow: {
        id: 'rw-1',
        trigger: { type: 'AVATAR_SUMMONED', actorId: 'p2' },
        turnOwnerId: 'p2',
        priorityPlayerId: 'p1',
        passedPlayerIds: []
      }
    };
    const begun = beginManualOverrideQueue(withWindow, 'p1', [{ kind: 'MANUAL_GRANT_KEYWORD', instanceId: avatar.instanceId, keyword: 'เตะไข่', duration: 'PERMANENT' }], undefined, 'kw-anytime');
    expect(begun.ok).toBe(true);
    expect(begun.state.pendingManualOverride?.actorId).toBe('p1');
    const approved = approveManualOverride(begun.state, 'p2', 'kw-approve');
    expect(approved.ok).toBe(true);
    expect(approved.applied).toBe(true);
    expect(avatarHasKeyword(approved.state.players.p1.avatarZone[0], 'เตะไข่', approved.state.turnNumber)).toBe(true);
  });
});
