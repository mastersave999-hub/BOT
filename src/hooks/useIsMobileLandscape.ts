'use client';

import { useEffect, useState } from 'react';

export const MOBILE_LANDSCAPE_MEDIA_QUERY = '(orientation: landscape) and (max-height: 540px)';

/**
 * Returns true strictly on compact mobile landscape viewports
 * (`(orientation: landscape) and (max-height: 540px)`).
 * Portrait phones, tablets, and desktop monitors always receive `false`.
 */
export function useIsMobileLandscape(): boolean {
  const [isMobileLandscape, setIsMobileLandscape] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const query = window.matchMedia(MOBILE_LANDSCAPE_MEDIA_QUERY);
    const update = (matches: boolean) => setIsMobileLandscape(matches);
    update(query.matches);

    const onChange = (event: MediaQueryListEvent) => update(event.matches);
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    // Safari < 14 fallback
    query.addListener(onChange);
    return () => query.removeListener(onChange);
  }, []);

  return isMobileLandscape;
}
