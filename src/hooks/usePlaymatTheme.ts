'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_PLAYMAT_THEME_ID,
  PLAYMAT_THEMES,
  isValidPlaymatThemeId,
  type PlaymatThemeId,
  type PlaymatThemeTokens,
} from '../components/game/playmatThemes';

export const PLAYMAT_THEME_STORAGE_KEY = 'bot_playmat_theme';

const PLAYMAT_THEME_EVENT = 'bot:playmat-theme-change';

function resolveStorage(customStorage?: Storage | null): Storage | null {
  if (customStorage !== undefined) return customStorage;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readPlaymatThemeId(customStorage?: Storage | null): PlaymatThemeId {
  const storage = resolveStorage(customStorage);
  if (!storage) return DEFAULT_PLAYMAT_THEME_ID;
  try {
    const raw = storage.getItem(PLAYMAT_THEME_STORAGE_KEY);
    return isValidPlaymatThemeId(raw) ? raw : DEFAULT_PLAYMAT_THEME_ID;
  } catch {
    return DEFAULT_PLAYMAT_THEME_ID;
  }
}

export function writePlaymatThemeId(themeId: PlaymatThemeId, customStorage?: Storage | null): void {
  const storage = resolveStorage(customStorage);
  if (storage) {
    try {
      storage.setItem(PLAYMAT_THEME_STORAGE_KEY, themeId);
    } catch {
      // Ignore private browsing or storage quota errors.
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<PlaymatThemeId>(PLAYMAT_THEME_EVENT, { detail: themeId }));
  }
}

/**
 * SSR-safe hook persisting the Playmat board theme (`darkMarker` | `notebookPaper`)
 * under `localStorage["bot_playmat_theme"]`. Independent from Lobby theme.
 */
export function usePlaymatTheme(): {
  themeId: PlaymatThemeId;
  theme: PlaymatThemeTokens;
  isNotebookPaper: boolean;
  setThemeId: (next: PlaymatThemeId) => void;
} {
  const [themeId, setThemeIdState] = useState<PlaymatThemeId>(DEFAULT_PLAYMAT_THEME_ID);

  useEffect(() => {
    setThemeIdState(readPlaymatThemeId());

    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PLAYMAT_THEME_STORAGE_KEY) {
        setThemeIdState(readPlaymatThemeId());
      }
    };

    const handleCustom = (event: Event) => {
      const detail = (event as CustomEvent<PlaymatThemeId>).detail;
      if (isValidPlaymatThemeId(detail)) {
        setThemeIdState(detail);
      } else {
        setThemeIdState(readPlaymatThemeId());
      }
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(PLAYMAT_THEME_EVENT, handleCustom);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(PLAYMAT_THEME_EVENT, handleCustom);
    };
  }, []);

  const setThemeId = useCallback((next: PlaymatThemeId) => {
    setThemeIdState(next);
    writePlaymatThemeId(next);
  }, []);

  return {
    themeId,
    theme: PLAYMAT_THEMES[themeId],
    isNotebookPaper: themeId === 'notebookPaper',
    setThemeId,
  };
}
