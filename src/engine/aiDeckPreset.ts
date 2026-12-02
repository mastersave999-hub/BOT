import type { Card } from './types';
import type { SavedAiDeck } from './localDeckPersistence';
import { shuffled, type LocalMatchSide } from './localMatch';
import { formatDeckToText, parseDeckText, type DeckTextParseResult } from './deckTextCodec';
import { getCardCopyLimit, validateDeck } from './deckValidator';
import { parseCardNameRules } from './cardTextAdapter';
import { normalizeCanonicalCard } from './reactionEngine';

export const DEFAULT_AI_DECK_NAME = 'เด็ค AI กำหนดเอง';

export interface AiDeckParseOutcome {
  parsed: DeckTextParseResult;
  canApply: boolean;
}

export function parseAiDeckCode(
  text: string,
  catalog: Card[],
  fallbackName = DEFAULT_AI_DECK_NAME
): AiDeckParseOutcome {
  const parsed = parseDeckText(text, catalog, fallbackName);
  const canApply = parsed.unknownCodes.length === 0 && parsed.validation.isValid;
  return { parsed, canApply };
}

export function toSavedAiDeck(
  parsed: DeckTextParseResult,
  rawCode: string,
  fallbackName = DEFAULT_AI_DECK_NAME
): SavedAiDeck | null {
  if (parsed.unknownCodes.length > 0 || !parsed.validation.isValid) {
    return null;
  }
  const mainDeck = parsed.mainDeck.map(normalizeCanonicalCard);
  const lifeDeck = parsed.lifeDeck.map(normalizeCanonicalCard);
  if (!validateDeck(mainDeck, lifeDeck).isValid) {
    return null;
  }
  return {
    name: (parsed.deckName ?? '').trim() || fallbackName,
    rawCode,
    mainDeck,
    lifeDeck,
    updatedAt: Date.now(),
  };
}

/**
 * Generates a random Rulebook v3.2 legal 50+5 deck from the card catalog and
 * formats it as a community deck code so players can face varied AI decks.
 */
export function generateRandomLegalAiDeck(
  catalog: Card[],
  deckName = 'เด็ค AI สุ่มใหม่'
): SavedAiDeck | null {
  const mainPool = catalog.filter(card => card.type !== 'Life' && !card.isBias);
  const lifePool = catalog.filter(card => card.type === 'Life');

  const onlyOnePool = shuffled(mainPool.filter(card => card.isOnlyOne));
  if (onlyOnePool.length === 0 || lifePool.length < 5) {
    return null;
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const mainDeck: Card[] = [];
    const nameCounts = new Map<string, number>();

    const canAddCard = (card: Card): boolean => {
      if (card.isBias) return false;
      if (card.isOnlyOne && mainDeck.some(existing => existing.isOnlyOne)) return false;
      const rules = parseCardNameRules(card);
      const primaryNames = new Set([card.name, ...rules.additionalPrimaryNames]);
      const copyLimit = getCardCopyLimit(card);
      for (const primaryName of primaryNames) {
        if ((nameCounts.get(primaryName) ?? 0) >= copyLimit) return false;
      }
      for (const alias of rules.secondaryNames) {
        const combined = (nameCounts.get(card.name) ?? 0) + (nameCounts.get(alias) ?? 0);
        if (combined >= 8) return false;
      }
      return true;
    };

    const addCard = (card: Card): void => {
      const normalized = normalizeCanonicalCard(card);
      mainDeck.push(normalized);
      const rules = parseCardNameRules(card);
      for (const primaryName of new Set([card.name, ...rules.additionalPrimaryNames])) {
        nameCounts.set(primaryName, (nameCounts.get(primaryName) ?? 0) + 1);
      }
    };

    const onlyOne = onlyOnePool[attempt % onlyOnePool.length];
    addCard(onlyOne);

    const candidates = shuffled(mainPool.filter(card => !card.isOnlyOne));
    for (const candidate of candidates) {
      if (mainDeck.length >= 50) break;
      const desiredCopies = Math.min(2, 50 - mainDeck.length);
      for (let copy = 0; copy < desiredCopies; copy += 1) {
        if (mainDeck.length >= 50 || !canAddCard(candidate)) break;
        addCard(candidate);
      }
    }

    // Second pass in case remaining slots are still short of 50.
    if (mainDeck.length < 50) {
      for (const candidate of candidates) {
        while (mainDeck.length < 50 && canAddCard(candidate)) {
          addCard(candidate);
        }
        if (mainDeck.length >= 50) break;
      }
    }

    const lifeDeck: Card[] = [];
    const lifeNames = new Set<string>();
    for (const lifeCard of shuffled(lifePool)) {
      if (lifeDeck.length >= 5) break;
      if (lifeNames.has(lifeCard.name)) continue;
      lifeNames.add(lifeCard.name);
      lifeDeck.push(normalizeCanonicalCard(lifeCard));
    }

    if (validateDeck(mainDeck, lifeDeck).isValid) {
      const rawCode = formatDeckToText(mainDeck, lifeDeck, deckName, catalog);
      return {
        name: deckName,
        rawCode,
        mainDeck,
        lifeDeck,
        updatedAt: Date.now(),
      };
    }
  }

  return null;
}

export interface BuildAiQuickMatchSideOptions {
  mode: 'DUEL' | 'AD_MUA';
  seatIndex: number;
  defaultOpponentName: string;
  customAiDeck: SavedAiDeck | null;
  fallbackSampleCards: Card[];
  fallbackStarterMain: Card[];
  fallbackStarterLife: Card[];
}

export function buildAiQuickMatchSide(options: BuildAiQuickMatchSideOptions): LocalMatchSide {
  const {
    mode,
    seatIndex,
    defaultOpponentName,
    customAiDeck,
    fallbackSampleCards,
    fallbackStarterMain,
    fallbackStarterLife,
  } = options;

  if (
    seatIndex === 0 &&
    customAiDeck &&
    customAiDeck.mainDeck.length === 50 &&
    customAiDeck.lifeDeck.length === 5
  ) {
    return {
      name: mode === 'AD_MUA' ? `AI ผู้เล่น 2 (${customAiDeck.name})` : `AI • ${customAiDeck.name}`,
      mainDeck: shuffled(customAiDeck.mainDeck.map(normalizeCanonicalCard)),
      lifeDeck: shuffled(customAiDeck.lifeDeck.map(normalizeCanonicalCard)),
      hideHand: true,
    };
  }

  const mainCandidates = shuffled(fallbackSampleCards.filter(card => card.type !== 'Life'));
  const lifeCandidates = shuffled(fallbackSampleCards.filter(card => card.type === 'Life'));
  return {
    name: mode === 'AD_MUA' ? `AI ผู้เล่น ${seatIndex + 2}` : defaultOpponentName,
    mainDeck: mainCandidates.length >= 50
      ? mainCandidates.slice(0, 50).map(normalizeCanonicalCard)
      : fallbackStarterMain.map(normalizeCanonicalCard),
    lifeDeck: lifeCandidates.length >= 5
      ? lifeCandidates.slice(0, 5).map(normalizeCanonicalCard)
      : fallbackStarterLife.map(normalizeCanonicalCard),
    hideHand: true,
  };
}
