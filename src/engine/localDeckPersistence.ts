import type { SavedDeck } from './authTypes';
import type { Card } from './types';
import { validateDeck } from './deckValidator';
import { normalizeCanonicalCard } from './reactionEngine';

const GUEST_DECKS_STORAGE_KEY = 'bot_guest_decks_v1';
const ACTIVE_GUEST_DECK_ID_KEY = 'bot_active_guest_deck_v1';
const AI_DECK_STORAGE_KEY = 'bot_quick_match_ai_deck_v1';

export interface SavedAiDeck {
  name: string;
  rawCode: string;
  mainDeck: Card[];
  lifeDeck: Card[];
  updatedAt: number;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadGuestDecks(): SavedDeck[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(GUEST_DECKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SavedDeck =>
          !!item &&
          typeof item === 'object' &&
          typeof (item as SavedDeck).id === 'string' &&
          typeof (item as SavedDeck).name === 'string' &&
          Array.isArray((item as SavedDeck).mainDeck) &&
          Array.isArray((item as SavedDeck).lifeDeck),
      )
      .map(deck => ({
        ...deck,
        mainDeck: deck.mainDeck.map(normalizeCanonicalCard),
        lifeDeck: deck.lifeDeck.map(normalizeCanonicalCard),
      }));
  } catch {
    return [];
  }
}

export function saveGuestDecks(decks: SavedDeck[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(GUEST_DECKS_STORAGE_KEY, JSON.stringify(decks));
  } catch {
    // Storage quota exceeded or restricted mode — keep in-memory state working.
  }
}

export function loadActiveGuestDeckId(): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    return storage.getItem(ACTIVE_GUEST_DECK_ID_KEY);
  } catch {
    return null;
  }
}

export function saveActiveGuestDeckId(deckId: string | null): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (deckId) {
      storage.setItem(ACTIVE_GUEST_DECK_ID_KEY, deckId);
    } else {
      storage.removeItem(ACTIVE_GUEST_DECK_ID_KEY);
    }
  } catch {}
}

export function loadAiDeck(): SavedAiDeck | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(AI_DECK_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as Partial<SavedAiDeck>;
    if (
      typeof candidate.name !== 'string' ||
      typeof candidate.rawCode !== 'string' ||
      !Array.isArray(candidate.mainDeck) ||
      !Array.isArray(candidate.lifeDeck)
    ) {
      return null;
    }
    const mainDeck = candidate.mainDeck.map(normalizeCanonicalCard);
    const lifeDeck = candidate.lifeDeck.map(normalizeCanonicalCard);
    if (!validateDeck(mainDeck, lifeDeck).isValid) return null;
    return {
      name: candidate.name.trim() || 'เด็ค AI กำหนดเอง',
      rawCode: candidate.rawCode,
      mainDeck,
      lifeDeck,
      updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveAiDeck(deck: SavedAiDeck | null): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (deck) {
      storage.setItem(AI_DECK_STORAGE_KEY, JSON.stringify(deck));
    } else {
      storage.removeItem(AI_DECK_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

