import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_PLAYER_ID,
  decodeNetMessage,
  encodeNetMessage,
  hostRoom,
  joinRoom,
  peerIdForRoomCode,
  reconnectGuestRoom,
  resumeHostRoom,
  type ConnectionStatusInfo,
  type DataConnectionLike,
  type MatchSession,
  type NetMessage,
  type PeerLike,
  type PlayerSetup,
} from '../src/engine/multiplayer';
import {
  HOST_BACKUP_STORAGE_KEY,
  ONLINE_SESSION_MAX_AGE_MS,
  ONLINE_SESSION_STORAGE_KEY,
  clearAllOnlineMatchPersistence,
  extractOwnLifeCardMap,
  loadHostMatchBackup,
  loadOnlineMatchSession,
  saveHostMatchBackup,
  saveOnlineMatchSession,
} from '../src/engine/onlineMatchPersistence';
import { ReconnectionOverlay } from '../src/components/game/ReconnectionOverlay';
import type { Card, CardInstance, GameState, MagicSubtype, PlayerState } from '../src/engine/types';

// ---------------------------------------------------------------------------
// Deterministic In-Memory PeerJS Broker (for fast, zero-flakiness tests)
// ---------------------------------------------------------------------------

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

class MockDataConnection implements DataConnectionLike {
  open = false;
  peerConn: MockDataConnection | null = null;
  sentPayloads: unknown[] = [];
  private listeners = new Map<string, Set<(...args: any[]) => void>>();

  on(event: string, cb: (...args: any[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(cb);
  }

  emit(event: string, ...args: any[]) {
    this.listeners.get(event)?.forEach(cb => cb(...args));
  }

  send(data: unknown) {
    if (!this.open) return;
    this.sentPayloads.push(data);
    const remote = this.peerConn;
    if (remote && remote.open) {
      remote.emit('data', data);
    }
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
    const remote = this.peerConn;
    if (remote && remote.open) {
      remote.open = false;
      remote.emit('close');
    }
  }

  /** Simulates an abrupt browser tab reload: closes WebRTC socket without sending LEAVE. */
  dropAbruptly() {
    if (!this.open) return;
    this.open = false;
    const remote = this.peerConn;
    if (remote && remote.open) {
      remote.open = false;
      remote.emit('close');
    }
  }
}

class MockPeer implements PeerLike {
  id: string;
  destroyed = false;
  disconnected = false;
  connections: MockDataConnection[] = [];
  private listeners = new Map<string, Set<(...args: any[]) => void>>();
  private broker: MockPeerBroker;

  constructor(id: string, broker: MockPeerBroker) {
    this.id = id;
    this.broker = broker;
  }

  on(event: string, cb: (...args: any[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(cb);
  }

  emit(event: string, ...args: any[]) {
    this.listeners.get(event)?.forEach(cb => cb(...args));
  }

  connect(targetPeerId: string): DataConnectionLike {
    const clientConn = new MockDataConnection();
    this.connections.push(clientConn);
    queueMicrotask(() => {
      if (this.destroyed) return;
      const hostPeer = this.broker.getActivePeer(targetPeerId);
      if (!hostPeer || hostPeer.destroyed) {
        this.emit('error', { type: 'peer-unavailable' });
        return;
      }
      const hostConn = new MockDataConnection();
      clientConn.peerConn = hostConn;
      hostConn.peerConn = clientConn;
      hostPeer.connections.push(hostConn);
      hostPeer.emit('connection', hostConn);
      clientConn.open = true;
      hostConn.open = true;
      hostConn.emit('open');
      clientConn.emit('open');
    });
    return clientConn;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.broker.unregisterPeer(this.id, this);
    this.connections.forEach(c => c.close());
  }

  /** Simulates an abrupt browser tab reload on this peer (no LEAVE sent). */
  simulateTabReload(holdIdUnavailableCount = 0) {
    this.destroyed = true;
    this.broker.unregisterPeer(this.id, this);
    if (holdIdUnavailableCount > 0) {
      this.broker.setUnavailableIdCountdown(this.id, holdIdUnavailableCount);
    }
    this.connections.forEach(c => c.dropAbruptly());
  }
}

class MockPeerBroker {
  private peers = new Map<string, MockPeer>();
  private unavailableIdRemaining = new Map<string, number>();
  private seq = 0;
  readonly peerAttempts: Array<{ requestedId?: string; result: 'open' | 'unavailable-id' }> = [];

  setUnavailableIdCountdown(peerId: string, count: number) {
    this.unavailableIdRemaining.set(peerId, count);
  }

  getActivePeer(peerId: string): MockPeer | undefined {
    return this.peers.get(peerId);
  }

  unregisterPeer(peerId: string, peer: MockPeer) {
    if (this.peers.get(peerId) === peer) {
      this.peers.delete(peerId);
    }
  }

  readonly factory = (requestedId?: string): PeerLike => {
    const id = requestedId ?? `ephemeral-peer-${++this.seq}`;
    const peer = new MockPeer(id, this);
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (peer.destroyed) return;
        const held = this.unavailableIdRemaining.get(id) ?? 0;
        if (held > 0) {
          this.unavailableIdRemaining.set(id, held - 1);
          this.peerAttempts.push({ requestedId, result: 'unavailable-id' });
          peer.emit('error', { type: 'unavailable-id' });
          return;
        }
        if (this.peers.has(id)) {
          this.peerAttempts.push({ requestedId, result: 'unavailable-id' });
          peer.emit('error', { type: 'unavailable-id' });
          return;
        }
        this.peers.set(id, peer);
        this.peerAttempts.push({ requestedId, result: 'open' });
        peer.emit('open', id);
      });
    });
    return peer;
  };
}

// ---------------------------------------------------------------------------
// Test Fixtures
// ---------------------------------------------------------------------------

function makeCard(name: string, printId: string, type: Card['type'] = 'Avatar'): Card {
  return {
    printId,
    name,
    type,
    subtype: null,
    cost: 1,
    gem: 1,
    power: 2,
    color: 'แดง',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: `https://example.test/${printId}.png`,
  };
}

function makeInstance(id: string, ownerId: string, card: Card, isFaceUp = true): CardInstance {
  return {
    instanceId: id,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp,
    attachedInstances: [],
    layerModifiers: [],
    card,
  };
}

function makePlayer(id: string, name: string, seat: number, lifeCards: Card[]): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [
      makeInstance(`${id}-deck-0`, id, makeCard(`Secret Deck ${id}`, `${id}-d0`, 'Avatar'), false),
    ],
    hand: [
      makeInstance(`${id}-hand-0`, id, makeCard(`Secret Hand ${id}`, `${id}-h0`, 'Avatar'), true),
    ],
    lifeDeck: lifeCards.map((c, idx) =>
      makeInstance(`${id}-life-${idx}`, id, c, idx === 1)
    ),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set<MagicSubtype>(['Normal']),
  };
}

function makeSetup(name: string, prefix: string): PlayerSetup {
  return {
    name,
    mainDeck: Array.from({ length: 5 }, (_, i) => makeCard(`${prefix} Main ${i}`, `${prefix}-m-${i}`, 'Avatar')),
    lifeDeck: Array.from({ length: 2 }, (_, i) => makeCard(`${prefix} Secret LIFE ${i}`, `${prefix}-life-${i}`, 'Life')),
  };
}

function buildTestMatchState(setups: PlayerSetup[]): GameState {
  const players: Record<string, PlayerState> = {};
  setups.forEach((setup, seat) => {
    const id = `player-${seat + 1}`;
    players[id] = makePlayer(id, setup.name, seat, setup.lifeDeck);
  });
  return {
    id: 'match-reconnect-1',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: setups.map((_, idx) => `player-${idx + 1}`),
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 3,
    roundNumber: 2,
    stateRevision: 5,
    landMagicZone: null,
    players,
    eventLog: [
      { timestamp: 1000, type: 'GAME_STARTED', description: 'เริ่มแมตช์ทดสอบ', actorId: 'system' },
    ],
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Online Match Reconnection (Guest & Host Reload Recovery)', () => {
  it('persists, restores, expires stale sessions, and clears cleanly on leave or match end', () => {
    const storage = new MemoryStorage();
    const hostSetup = makeSetup('HostPlayer', 'H');
    const guestSetup = makeSetup('GuestPlayer', 'G');
    const state = buildTestMatchState([hostSetup, guestSetup]);
    const now = 1_700_000_000_000;

    saveOnlineMatchSession(
      {
        roomId: 'BOT-ABCDE',
        matchId: state.id,
        role: 'guest',
        playerId: 'player-2',
        playerName: 'GuestPlayer',
        reconnectToken: 'tok-guest-1',
        mode: 'DUEL',
        ruleMode: 'HYBRID',
        savedAt: now,
        ownLifeCards: extractOwnLifeCardMap(state, 'player-2'),
        lastKnownState: state,
      },
      storage
    );

    const loaded = loadOnlineMatchSession({ storage, now: now + 10_000 });
    expect(loaded).not.toBeNull();
    expect(loaded?.roomId).toBe('BOT-ABCDE');
    expect(loaded?.reconnectToken).toBe('tok-guest-1');
    expect(loaded?.ownLifeCards?.['player-2-life-0']?.name).toBe('G Secret LIFE 0');
    expect(loaded?.lastKnownState?.players['player-1'].usedMagicTypesThisTurn).toBeInstanceOf(Set);
    expect(loaded?.lastKnownState?.players['player-1'].usedMagicTypesThisTurn.has('Normal')).toBe(true);

    // Stale session past threshold must be ignored and evicted.
    const stale = loadOnlineMatchSession({ storage, now: now + ONLINE_SESSION_MAX_AGE_MS + 1 });
    expect(stale).toBeNull();
    expect(storage.getItem(ONLINE_SESSION_STORAGE_KEY)).toBeNull();

    // Host backup round-trips authoritative state + registry, and clears when match ends or leaves.
    saveHostMatchBackup(
      {
        roomId: 'BOT-ABCDE',
        matchId: state.id,
        mode: 'DUEL',
        ruleMode: 'HYBRID',
        state,
        winnerName: null,
        playerRegistry: {
          'player-1': { playerId: 'player-1', seat: 0, name: 'HostPlayer', reconnectToken: 'tok-host' },
          'player-2': { playerId: 'player-2', seat: 1, name: 'GuestPlayer', reconnectToken: 'tok-guest' },
        },
        savedAt: now,
      },
      storage
    );
    const loadedBackup = loadHostMatchBackup({ storage, now: now + 5_000 });
    expect(loadedBackup?.playerRegistry['player-2'].reconnectToken).toBe('tok-guest');
    expect(loadedBackup?.state.turnNumber).toBe(3);

    // Intentional leave / match end clears both session & backup completely.
    clearAllOnlineMatchPersistence(storage);
    expect(storage.getItem(ONLINE_SESSION_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(HOST_BACKUP_STORAGE_KEY)).toBeNull();

    // Finished Host backup with winnerName must never resume.
    saveHostMatchBackup(
      {
        roomId: 'BOT-ABCDE',
        matchId: state.id,
        mode: 'DUEL',
        state,
        winnerName: 'HostPlayer',
        playerRegistry: {
          'player-1': { playerId: 'player-1', seat: 0, name: 'HostPlayer', reconnectToken: 'tok-host' },
        },
        savedAt: now,
      },
      storage
    );
    expect(loadHostMatchBackup({ storage, now: now + 1000 })).toBeNull();
  });

  it('Scenario 1: Guest reload -> reconnect -> Zero-Leak snapshot restore -> Host 45s disconnect timer cleared', async () => {
    vi.useFakeTimers();
    const broker = new MockPeerBroker();
    const hostSetup = makeSetup('โฮสต์', 'H');
    const guestSetup = makeSetup('ผู้ท้าชิง', 'G');

    let hostSession: MatchSession | null = null;
    let guestSession: MatchSession | null = null;

    hostRoom(
      'DUEL',
      hostSetup,
      buildTestMatchState,
      {
        onStatus: () => {},
        onError: err => { throw new Error(`Host error: ${err}`); },
        onReady: s => { hostSession = s; },
      },
      { peerFactory: broker.factory, roomCode: 'BOT-RECON' }
    );
    await flushMicrotasks();

    joinRoom(
      'BOT-RECON',
      guestSetup,
      {
        onStatus: () => {},
        onError: err => { throw new Error(`Guest error: ${err}`); },
        onReady: s => { guestSession = s; },
      },
      { peerFactory: broker.factory }
    );
    await flushMicrotasks();

    expect(hostSession).not.toBeNull();
    expect(guestSession).not.toBeNull();
    expect(guestSession!.reconnectToken).toBeTruthy();

    const hostStatuses: ConnectionStatusInfo[] = [];
    const peerLeftSpy = vi.fn();
    const hostCloseSpy = vi.fn();
    hostSession!.link.onConnectionStatus?.(s => hostStatuses.push(s));
    hostSession!.link.onPeerLeft?.(peerLeftSpy);
    hostSession!.link.onClose(hostCloseSpy);

    // Host advances authoritative state before Guest reloads (Turn 5, Host has secret cards).
    const advancedState: GameState = {
      ...hostSession!.initialState,
      turnNumber: 5,
      currentPhase: 'BATTLE',
      stateRevision: 9,
    };
    hostSession!.link.updateAuthoritativeState?.(advancedState, null);

    // Persist Guest session (including Guest's own face-down LIFE map) before simulated F5 reload.
    const guestStorage = new MemoryStorage();
    saveOnlineMatchSession(
      {
        roomId: guestSession!.code,
        matchId: guestSession!.initialState.id,
        role: 'guest',
        playerId: guestSession!.myPlayerId,
        playerName: guestSetup.name,
        reconnectToken: guestSession!.reconnectToken!,
        mode: 'DUEL',
        savedAt: Date.now(),
        ownLifeCards: extractOwnLifeCardMap(guestSession!.initialState, guestSession!.myPlayerId),
        lastKnownState: guestSession!.initialState,
      },
      guestStorage
    );

    // Simulate Guest tab reload (abrupt socket drop, no LEAVE sent).
    const hostPeer = broker.getActivePeer(peerIdForRoomCode('BOT-RECON'))!;
    expect(hostPeer.connections.length).toBe(1);
    hostPeer.connections[0].peerConn!.dropAbruptly();
    await flushMicrotasks();

    // Host must NOT fire onPeerLeft or onClose immediately; it enters 45s RECONNECTING grace window.
    expect(peerLeftSpy).not.toHaveBeenCalled();
    expect(hostCloseSpy).not.toHaveBeenCalled();
    expect(hostStatuses.at(-1)?.state).toBe('RECONNECTING');
    expect(hostStatuses.at(-1)?.reconnectingPlayerIds).toEqual(['player-2']);

    // Negative security check: forged reconnectToken must be rejected by Host.
    const attackerPeer = broker.factory() as MockPeer;
    await flushMicrotasks();
    const attackerConn = attackerPeer.connect(peerIdForRoomCode('BOT-RECON')) as MockDataConnection;
    const attackerMessages: NetMessage[] = [];
    attackerConn.on('data', raw => {
      const m = decodeNetMessage(raw);
      if (m) attackerMessages.push(m);
    });
    await flushMicrotasks();
    attackerConn.send(encodeNetMessage({
      type: 'RECONNECT',
      matchId: advancedState.id,
      playerId: 'player-2',
      reconnectToken: 'forged-wrong-token',
    }));
    await flushMicrotasks();
    expect(attackerMessages.some(m => m.type === 'REJECT')).toBe(true);
    expect(hostStatuses.at(-1)?.state).toBe('RECONNECTING');

    // 10 seconds later, reloaded Guest tab loads persisted session and calls reconnectGuestRoom.
    vi.advanceTimersByTime(10_000);
    const savedGuest = loadOnlineMatchSession({ storage: guestStorage })!;
    expect(savedGuest).not.toBeNull();

    const recoveredGuest = reconnectGuestRoom(
      {
        roomId: savedGuest.roomId,
        matchId: savedGuest.matchId,
        playerId: savedGuest.playerId,
        playerName: savedGuest.playerName,
        reconnectToken: savedGuest.reconnectToken,
        ownLifeCards: savedGuest.ownLifeCards,
        lastKnownState: savedGuest.lastKnownState!,
      },
      { peerFactory: broker.factory }
    );

    const guestStatuses: ConnectionStatusInfo[] = [];
    const guestMessages: NetMessage[] = [];
    recoveredGuest.link.onConnectionStatus?.(s => guestStatuses.push(s));
    recoveredGuest.link.onMessage(m => guestMessages.push(m));
    await flushMicrotasks();

    // Both sides return to CONNECTED!
    expect(hostStatuses.at(-1)?.state).toBe('CONNECTED');
    expect(hostStatuses.at(-1)?.reconnectingPlayerIds).toEqual([]);
    expect(guestStatuses.at(-1)?.state).toBe('CONNECTED');

    // Guest received authoritative Turn 5 / BATTLE snapshot via forceResync.
    const resyncMsg = guestMessages.find(m => m.type === 'SYNC');
    expect(resyncMsg?.type).toBe('SYNC');
    if (resyncMsg?.type !== 'SYNC') return;
    expect(resyncMsg.forceResync).toBe(true);
    expect(resyncMsg.state.turnNumber).toBe(5);
    expect(resyncMsg.state.currentPhase).toBe('BATTLE');

    // ZERO-LEAK RULE: Host's private hand, deck, and face-down LIFE MUST be redacted!
    expect(resyncMsg.state.players['player-1'].hand[0].card.name).toBe('Hidden card');
    expect(resyncMsg.state.players['player-1'].deck[0].card.name).toBe('Hidden card');
    expect(resyncMsg.state.players['player-1'].lifeDeck[0].card.name).toBe('Face-down LIFE');
    // Host's face-up LIFE card remains visible.
    expect(resyncMsg.state.players['player-1'].lifeDeck[1].card.name).toBe('H Secret LIFE 1');
    expect(JSON.stringify(resyncMsg.state)).not.toContain('Secret Hand player-1');
    expect(JSON.stringify(resyncMsg.state)).not.toContain('Secret Deck player-1');
    expect(JSON.stringify(resyncMsg.state)).not.toContain('H Secret LIFE 0');

    // Guest's OWN face-down LIFE was restored from Guest's local ownLifeCards map!
    expect(resyncMsg.state.players['player-2'].lifeDeck[0].card.name).toBe('G Secret LIFE 0');

    // Advance well past the original 45s disconnect timer -> timer was CANCELLED, no disconnect!
    vi.advanceTimersByTime(50_000);
    await flushMicrotasks();
    expect(peerLeftSpy).not.toHaveBeenCalled();
    expect(hostCloseSpy).not.toHaveBeenCalled();

    hostSession!.link.close();
    recoveredGuest.link.close();
  });

  it('Scenario 2: Host reload -> storage backup recovery -> unavailable-id retry backoff -> Guest auto-rejoin & sync', async () => {
    vi.useFakeTimers();
    const broker = new MockPeerBroker();
    const hostStorage = new MemoryStorage();
    const hostSetup = makeSetup('โฮสต์หลัก', 'H');
    const guestSetup = makeSetup('เกสต์หลัก', 'G');

    let hostSession: MatchSession | null = null;
    let guestSession: MatchSession | null = null;

    hostRoom(
      'DUEL',
      hostSetup,
      buildTestMatchState,
      {
        onStatus: () => {},
        onError: err => { throw new Error(`Host error: ${err}`); },
        onReady: s => { hostSession = s; },
      },
      { peerFactory: broker.factory, roomCode: 'BOT-HREC1' }
    );
    await flushMicrotasks();

    joinRoom(
      'BOT-HREC1',
      guestSetup,
      {
        onStatus: () => {},
        onError: err => { throw new Error(`Guest error: ${err}`); },
        onReady: s => { guestSession = s; },
      },
      { peerFactory: broker.factory }
    );
    await flushMicrotasks();

    expect(hostSession).not.toBeNull();
    expect(guestSession).not.toBeNull();

    // Host saves latest authoritative backup (Turn 7) to browser storage.
    const turn7State: GameState = {
      ...hostSession!.initialState,
      turnNumber: 7,
      currentPhase: 'END',
      stateRevision: 14,
    };
    saveHostMatchBackup(
      {
        roomId: hostSession!.code,
        matchId: turn7State.id,
        mode: turn7State.mode,
        ruleMode: turn7State.ruleMode,
        state: turn7State,
        winnerName: null,
        playerRegistry: hostSession!.playerRegistry!,
        savedAt: Date.now(),
      },
      hostStorage
    );

    const guestStatuses: ConnectionStatusInfo[] = [];
    const guestMessages: NetMessage[] = [];
    const guestCloseSpy = vi.fn();
    guestSession!.link.onConnectionStatus?.(s => guestStatuses.push(s));
    guestSession!.link.onMessage(m => guestMessages.push(m));
    guestSession!.link.onClose(guestCloseSpy);

    // Simulate Host abrupt page reload where PeerJS signaling server holds the old Peer ID
    // for 3 attempts (raising `unavailable-id` 3 times before releasing it!).
    const oldHostPeer = broker.getActivePeer(peerIdForRoomCode('BOT-HREC1'))!;
    oldHostPeer.simulateTabReload(3);
    await flushMicrotasks();

    // Guest must NOT be kicked back to lobby; it transitions to RECONNECTING with 45s countdown.
    expect(guestCloseSpy).not.toHaveBeenCalled();
    expect(guestStatuses.at(-1)?.state).toBe('RECONNECTING');
    expect(guestStatuses.at(-1)?.deadlineAt).toBeDefined();

    // Reloaded Host tab loads backup from storage and reclaims the EXACT same roomId.
    const backup = loadHostMatchBackup({ storage: hostStorage })!;
    expect(backup).not.toBeNull();
    expect(backup.roomId).toBe('BOT-HREC1');

    const recoveredHost = resumeHostRoom(
      {
        roomId: backup.roomId,
        state: backup.state,
        winnerName: backup.winnerName,
        playerRegistry: backup.playerRegistry,
      },
      {
        peerFactory: broker.factory,
        unavailableIdBackoffMs: [1000, 1500, 2000],
        reconnectRetryIntervalMs: 2000,
      }
    );

    const hostStatuses: ConnectionStatusInfo[] = [];
    const hostMessages: NetMessage[] = [];
    recoveredHost.link.onConnectionStatus?.(s => hostStatuses.push(s));
    recoveredHost.link.onMessage(m => hostMessages.push(m));
    await flushMicrotasks();

    // Attempt 1 hit `unavailable-id`; Host is retrying with backoff.
    expect(hostStatuses.at(-1)?.state).toBe('RECONNECTING');
    expect(
      broker.peerAttempts.filter(a => a.requestedId === peerIdForRoomCode('BOT-HREC1') && a.result === 'unavailable-id')
    ).toHaveLength(1);

    // Advance through backoff retries: +1000ms (attempt 2 unavailable-id), +1500ms (attempt 3 unavailable-id),
    // +2000ms (attempt 4 succeeds and reclaims BOT-HREC1!).
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    const hostReclaimAttempts = broker.peerAttempts.filter(a => a.requestedId === peerIdForRoomCode('BOT-HREC1'));
    expect(hostReclaimAttempts.filter(a => a.result === 'unavailable-id')).toHaveLength(3);
    expect(hostReclaimAttempts.at(-1)?.result).toBe('open');

    // Advance slightly so Guest's 2s retry poll connects to the reclaimed Host peer!
    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();

    // Both Host and Guest are CONNECTED again!
    expect(hostStatuses.at(-1)?.state).toBe('CONNECTED');
    expect(guestStatuses.at(-1)?.state).toBe('CONNECTED');
    expect(guestCloseSpy).not.toHaveBeenCalled();

    // Guest received Turn 7 restored snapshot from Host with Zero-Leak intact!
    const syncMsg = guestMessages.find(m => m.type === 'SYNC');
    expect(syncMsg?.type).toBe('SYNC');
    if (syncMsg?.type !== 'SYNC') return;
    expect(syncMsg.forceResync).toBe(true);
    expect(syncMsg.state.turnNumber).toBe(7);
    expect(syncMsg.state.currentPhase).toBe('END');
    expect(syncMsg.state.players[HOST_PLAYER_ID].hand[0].card.name).toBe('Hidden card');
    expect(syncMsg.state.players['player-2'].lifeDeck[0].card.name).toBe('G Secret LIFE 0');

    // Bidirectional messages work on the rebound link (Guest -> Host EMOTE).
    guestSession!.link.send({
      type: 'EMOTE',
      senderId: 'player-2',
      senderName: guestSetup.name,
      emoteId: 'gg',
      text: 'กลับมาแล้ว!',
      sentAt: Date.now(),
    });
    await flushMicrotasks();
    expect(hostMessages.some(m => m.type === 'EMOTE' && m.text === 'กลับมาแล้ว!')).toBe(true);

    recoveredHost.link.close();
    guestSession!.link.close();
  });

  it('Scenario 3: intentional LEAVE triggers immediate disconnect, while unrecovered drop expires after 45s', async () => {
    vi.useFakeTimers();
    const broker = new MockPeerBroker();
    const hostSetup = makeSetup('HostA', 'HA');
    const guestSetup = makeSetup('GuestB', 'GB');

    let hostSession: MatchSession | null = null;
    let guestSession: MatchSession | null = null;

    hostRoom(
      'DUEL',
      hostSetup,
      buildTestMatchState,
      {
        onStatus: () => {},
        onError: err => { throw new Error(err); },
        onReady: s => { hostSession = s; },
      },
      { peerFactory: broker.factory, roomCode: 'BOT-LEAVE' }
    );
    await flushMicrotasks();
    joinRoom(
      'BOT-LEAVE',
      guestSetup,
      {
        onStatus: () => {},
        onError: err => { throw new Error(err); },
        onReady: s => { guestSession = s; },
      },
      { peerFactory: broker.factory }
    );
    await flushMicrotasks();

    const hostPeerLeft = vi.fn();
    const hostClosed = vi.fn();
    hostSession!.link.onPeerLeft?.(hostPeerLeft);
    hostSession!.link.onClose(hostClosed);

    // Guest intentionally clicks Leave Match -> sends LEAVE -> Host knows immediately (no 45s wait).
    guestSession!.link.close();
    await flushMicrotasks();
    expect(hostPeerLeft).toHaveBeenCalledWith('player-2');
    expect(hostClosed).toHaveBeenCalledTimes(1);

    // Second room: abrupt drop with NO reconnect expires at 45s.
    let host2: MatchSession | null = null;
    let guest2: MatchSession | null = null;
    hostRoom(
      'DUEL',
      hostSetup,
      buildTestMatchState,
      {
        onStatus: () => {},
        onError: err => { throw new Error(err); },
        onReady: s => { host2 = s; },
      },
      { peerFactory: broker.factory, roomCode: 'BOT-TIME1' }
    );
    await flushMicrotasks();
    joinRoom(
      'BOT-TIME1',
      guestSetup,
      {
        onStatus: () => {},
        onError: err => { throw new Error(err); },
        onReady: s => { guest2 = s; },
      },
      { peerFactory: broker.factory }
    );
    await flushMicrotasks();

    const host2Closed = vi.fn();
    host2!.link.onClose(host2Closed);
    const host2Peer = broker.getActivePeer(peerIdForRoomCode('BOT-TIME1'))!;
    host2Peer.connections[0].peerConn!.dropAbruptly();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(44_000);
    expect(host2Closed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_500);
    expect(host2Closed).toHaveBeenCalledTimes(1);

    host2!.link.close();
    guest2!.link.close();
  });

  it('renders ReconnectionOverlay with countdown and Leave Match button, plus non-blocking Ad-Mua banner', () => {
    const blockingHtml = renderToStaticMarkup(
      <ReconnectionOverlay
        status={{
          state: 'RECONNECTING',
          reason: 'โฮสต์หลุดการเชื่อมต่อ — กำลังเชื่อมต่อใหม่...',
          deadlineAt: Date.now() + 30_000,
        }}
        roomCode="BOT-K7M2Q"
        onLeaveMatch={() => {}}
      />
    );
    expect(blockingHtml).toContain('กำลังเชื่อมต่อใหม่…');
    expect(blockingHtml).toContain('โฮสต์หลุดการเชื่อมต่อ — กำลังเชื่อมต่อใหม่...');
    expect(blockingHtml).toContain('BOT-K7M2Q');
    expect(blockingHtml).toContain('ออกจากห้อง (Leave Match)');
    expect(blockingHtml).toContain('วินาที');

    const bannerHtml = renderToStaticMarkup(
      <ReconnectionOverlay
        status={{
          state: 'CONNECTED',
          deadlineAt: Date.now() + 25_000,
          reconnectingPlayerIds: ['player-3'],
        }}
        reconnectingNames={['ผู้เล่น 3']}
        onLeaveMatch={() => {}}
      />
    );
    expect(bannerHtml).toContain('กำลังรอ ผู้เล่น 3 เชื่อมต่อกลับ…');
  });
});
