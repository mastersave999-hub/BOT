'use client';

import { useCallback, useEffect, useState } from 'react';

export type LobbyThemeId = 'notebookLight' | 'notebookDark';

export const LOBBY_THEME_STORAGE_KEY = 'bot_lobby_theme';
export const DEFAULT_LOBBY_THEME: LobbyThemeId = 'notebookLight';

const LOBBY_THEME_EVENT = 'bot:lobby-theme-change';

function resolveStorage(customStorage?: Storage | null): Storage | null {
  if (customStorage !== undefined) return customStorage;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isValidLobbyTheme(value: unknown): value is LobbyThemeId {
  return value === 'notebookLight' || value === 'notebookDark';
}

export function readLobbyTheme(customStorage?: Storage | null): LobbyThemeId {
  const storage = resolveStorage(customStorage);
  if (!storage) return DEFAULT_LOBBY_THEME;
  try {
    const raw = storage.getItem(LOBBY_THEME_STORAGE_KEY);
    return isValidLobbyTheme(raw) ? raw : DEFAULT_LOBBY_THEME;
  } catch {
    return DEFAULT_LOBBY_THEME;
  }
}

export function writeLobbyTheme(theme: LobbyThemeId, customStorage?: Storage | null): void {
  const storage = resolveStorage(customStorage);
  if (storage) {
    try {
      storage.setItem(LOBBY_THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore private browsing or storage quota errors.
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<LobbyThemeId>(LOBBY_THEME_EVENT, { detail: theme }));
  }
}

/**
 * SSR-safe hook persisting the Lobby / Menu theme (`notebookLight` | `notebookDark`)
 * under `localStorage["bot_lobby_theme"]`. Independent from Playmat theme.
 */
export function useLobbyTheme() {
  const [theme, setThemeState] = useState<LobbyThemeId>(DEFAULT_LOBBY_THEME);

  useEffect(() => {
    setThemeState(readLobbyTheme());

    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === LOBBY_THEME_STORAGE_KEY) {
        setThemeState(readLobbyTheme());
      }
    };

    const handleCustom = (event: Event) => {
      const detail = (event as CustomEvent<LobbyThemeId>).detail;
      if (isValidLobbyTheme(detail)) {
        setThemeState(detail);
      } else {
        setThemeState(readLobbyTheme());
      }
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(LOBBY_THEME_EVENT, handleCustom);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(LOBBY_THEME_EVENT, handleCustom);
    };
  }, []);

  const setTheme = useCallback((next: LobbyThemeId) => {
    setThemeState(next);
    writeLobbyTheme(next);
  }, []);

  return {
    theme,
    isDark: theme === 'notebookDark',
    setTheme,
  };
}
