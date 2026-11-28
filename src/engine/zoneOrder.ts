/**
 * Shared ordering helper for public pile viewers (Hell / Dark Dimension).
 *
 * Zone arrays append new cards at the end (`[...pile, card]`), so the LAST
 * element is the most recent card — the top of the pile. Viewers list cards
 * top (newest) → bottom (oldest).
 */

/** The pile ordered top (newest) → bottom (oldest). */
export function pileTopToBottom<T>(pile: readonly T[]): T[] {
  return [...pile].reverse();
}

/** The most recent card in the pile, or null when the pile is empty. */
export function pileTopCard<T>(pile: readonly T[]): T | null {
  return pile.length > 0 ? pile[pile.length - 1] : null;
}
