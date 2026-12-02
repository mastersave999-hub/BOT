'use client';

import React, { createContext, useContext } from 'react';
import { ClerkProvider } from '@clerk/nextjs';
import { thTH } from '@clerk/localizations';

const DEFAULT_CLERK_ENABLED = !!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
const ClerkEnabledContext = createContext<boolean>(DEFAULT_CLERK_ENABLED);

export function useClerkEnabled(): boolean {
  return useContext(ClerkEnabledContext);
}

interface ClerkAuthProviderProps {
  publishableKey?: string;
  children: React.ReactNode;
}

export function ClerkAuthProvider({ publishableKey, children }: ClerkAuthProviderProps) {
  const key = publishableKey?.trim() || undefined;
  const enabled = !!key;

  return (
    <ClerkEnabledContext.Provider value={enabled}>
      {enabled ? (
        <ClerkProvider localization={thTH} publishableKey={key}>
          {children}
        </ClerkProvider>
      ) : (
        children
      )}
    </ClerkEnabledContext.Provider>
  );
}
