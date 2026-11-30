import type { SavedDeck } from './authTypes';
import { normalizeCanonicalCard } from './reactionEngine';

const GUEST_DECKS_STORAGE_KEY = 'bot_guest_decks_v1';
const ACTIVE_GUEST_DECK_ID_KEY = 'bot_active_guest_deck_v1';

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
