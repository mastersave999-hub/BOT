import type { Card, GameState, RoomRuleMode } from './types';
import type { PlayerRegistryEntry, RoomMode } from './multiplayer';

export const ONLINE_SESSION_STORAGE_KEY = 'botc:online-session:v1';
export const HOST_BACKUP_STORAGE_KEY = 'botc:online-host-backup:v1';

/** Ignore persisted online sessions older than 5 minutes (safe beyond the 45s reconnect window). */
export const ONLINE_SESSION_MAX_AGE_MS = 5 * 60 * 1000;

export interface PersistedOnlineSession {
  roomId: string;
  matchId: string;
  role: 'host' | 'guest';
  playerId: string;
  playerName: string;
  reconnectToken: string;
  mode: RoomMode;
  ruleMode?: RoomRuleMode;
  savedAt: number;
  /**
   * Guest-only: preserves this player's own face-down LIFE card identities across
   * a page reload without ever sending them to the Host (preserves Zero-Leak).
   */
  ownLifeCards?: Record<string, Card>;
  /** Guest-only: latest sanitized GameState for immediate render while reconnecting. */
  lastKnownState?: GameState;
}

export interface PersistedHostBackup {
  roomId: string;
  matchId: string;
  mode: RoomMode;
  ruleMode?: RoomRuleMode;
  state: GameState;
  winnerName: string | null;
  playerRegistry: Record<string, PlayerRegistryEntry>;
  savedAt: number;
}

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Set) return { __set: [...value] };
  return value;
}

function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && Array.isArray((value as { __set?: unknown }).__set)) {
    return new Set((value as { __set: unknown[] }).__set);
  }
  return value;
}

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  if (typeof window === 'undefined') return null;
  try {
    // sessionStorage survives F5/reload in the same tab AND stays isolated per tab,
    // so Host and Guest can play/test simultaneously in 2 tabs on the same origin.
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function extractOwnLifeCardMap(state: GameState, playerId: string): Record<string, Card> {
  const player = state.players[playerId];
  if (!player) return {};
  const map: Record<string, Card> = {};
  for (const life of player.lifeDeck) {
    if (life.card.printId !== 'hidden-life-card') {
      map[life.instanceId] = life.card;
    }
  }
  return map;
}

export function restoreOwnLifeCardsFromMap(
  state: GameState,
  ownLifeCards: Record<string, Card> | undefined,
  playerId: string
): GameState {
  if (!ownLifeCards) return state;
  const player = state.players[playerId];
  if (!player) return state;
  let changed = false;
  const lifeDeck = player.lifeDeck.map(card => {
    if (card.card.printId !== 'hidden-life-card') return card;
    const known = ownLifeCards[card.instanceId];
    if (!known) return card;
    changed = true;
    return { ...card, card: known };
  });
  if (!changed) return state;
  return {
    ...state,
    players: {
      ...state.players,
      [playerId]: { ...player, lifeDeck },
    },
  };
}

export function saveOnlineMatchSession(
  session: PersistedOnlineSession,
  storage?: Storage | null
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(
      ONLINE_SESSION_STORAGE_KEY,
      JSON.stringify({ ...session, savedAt: session.savedAt || Date.now() }, replacer)
    );
  } catch {
    // Ignore private-mode / quota errors so gameplay continues unaffected.
  }
}

export function loadOnlineMatchSession(
  options?: { storage?: Storage | null; now?: number; maxAgeMs?: number }
): PersistedOnlineSession | null {
  const store = resolveStorage(options?.storage);
  if (!store) return null;
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? ONLINE_SESSION_MAX_AGE_MS;
  try {
    const raw = store.getItem(ONLINE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw, reviver) as Partial<PersistedOnlineSession> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.roomId !== 'string' ||
      !parsed.roomId ||
      typeof parsed.matchId !== 'string' ||
      !parsed.matchId ||
      (parsed.role !== 'host' && parsed.role !== 'guest') ||
      typeof parsed.playerId !== 'string' ||
      !parsed.playerId ||
      typeof parsed.playerName !== 'string' ||
      typeof parsed.reconnectToken !== 'string' ||
      !parsed.reconnectToken ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt)
    ) {
      store.removeItem(ONLINE_SESSION_STORAGE_KEY);
      return null;
    }
    if (now - parsed.savedAt > maxAgeMs) {
      store.removeItem(ONLINE_SESSION_STORAGE_KEY);
      return null;
    }
    return {
      roomId: parsed.roomId,
      matchId: parsed.matchId,
      role: parsed.role,
      playerId: parsed.playerId,
      playerName: parsed.playerName,
      reconnectToken: parsed.reconnectToken,
      mode: parsed.mode === 'AD_MUA' ? 'AD_MUA' : 'DUEL',
      ruleMode: parsed.ruleMode,
      savedAt: parsed.savedAt,
      ...(parsed.ownLifeCards ? { ownLifeCards: parsed.ownLifeCards } : {}),
      ...(parsed.lastKnownState ? { lastKnownState: parsed.lastKnownState } : {}),
    };
  } catch {
    try {
      store.removeItem(ONLINE_SESSION_STORAGE_KEY);
    } catch {}
    return null;
  }
}

export function clearOnlineMatchSession(storage?: Storage | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(ONLINE_SESSION_STORAGE_KEY);
  } catch {}
}

export function saveHostMatchBackup(
  backup: PersistedHostBackup,
  storage?: Storage | null
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(
      HOST_BACKUP_STORAGE_KEY,
      JSON.stringify({ ...backup, savedAt: backup.savedAt || Date.now() }, replacer)
    );
  } catch {
    // Ignore storage failures.
  }
}

export function loadHostMatchBackup(
  options?: { storage?: Storage | null; now?: number; maxAgeMs?: number }
): PersistedHostBackup | null {
  const store = resolveStorage(options?.storage);
  if (!store) return null;
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? ONLINE_SESSION_MAX_AGE_MS;
  try {
    const raw = store.getItem(HOST_BACKUP_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw, reviver) as Partial<PersistedHostBackup> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.roomId !== 'string' ||
      !parsed.roomId ||
      typeof parsed.matchId !== 'string' ||
      !parsed.matchId ||
      !parsed.state ||
      typeof parsed.state !== 'object' ||
      !parsed.playerRegistry ||
      typeof parsed.playerRegistry !== 'object' ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt)
    ) {
      store.removeItem(HOST_BACKUP_STORAGE_KEY);
      return null;
    }
    if (parsed.winnerName || parsed.state.winnerId || now - parsed.savedAt > maxAgeMs) {
      store.removeItem(HOST_BACKUP_STORAGE_KEY);
      return null;
    }
    return {
      roomId: parsed.roomId,
      matchId: parsed.matchId,
      mode: parsed.mode === 'AD_MUA' ? 'AD_MUA' : 'DUEL',
      ruleMode: parsed.ruleMode,
      state: parsed.state,
      winnerName: parsed.winnerName ?? null,
      playerRegistry: parsed.playerRegistry,
      savedAt: parsed.savedAt,
    };
  } catch {
    try {
      store.removeItem(HOST_BACKUP_STORAGE_KEY);
    } catch {}
    return null;
  }
}

export function clearHostMatchBackup(storage?: Storage | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(HOST_BACKUP_STORAGE_KEY);
  } catch {}
}

export function clearAllOnlineMatchPersistence(storage?: Storage | null): void {
  clearOnlineMatchSession(storage);
  clearHostMatchBackup(storage);
}
