import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import cardsData from '../cards_clean.json';
import sampleCardsData from '../src/engine/sampleCards.json';
import starterDeckData from '../src/engine/starterDeck.json';
import type { Card } from '../src/engine/types';
import { validateDeck } from '../src/engine/deckValidator';
import { createLocalMatchState } from '../src/engine/localMatch';
import { loadAiDeck, saveAiDeck } from '../src/engine/localDeckPersistence';
import {
  buildAiQuickMatchSide,
  generateRandomLegalAiDeck,
  parseAiDeckCode,
  toSavedAiDeck,
} from '../src/engine/aiDeckPreset';
import { AiDeckModal } from '../src/components/lobby/AiDeckModal';

const catalog = cardsData as Card[];
const sampleCards = sampleCardsData as Card[];
const starterMain = starterDeckData.mainDeck as Card[];
const starterLife = starterDeckData.lifeDeck as Card[];

const SUD_HOD_TEXT = `สุดโหด

Main Deck

4x SD01-001-SR
4x SD01-002-R
4x SD01-003-C
4x SD01-004-SR
4x SD01-006-R
4x SD01-007-SR
4x SD01-008-R
4x SD01-009-C
4x SD01-010-SR
4x SD01-011-R
4x SD01-012-SR
3x SD01-013-R
1x SD01-005-C
2x SD01-014-SR

Life Cards

1x SD01-021-SR
1x SD01-022-R
1x SD01-023-C
1x SD01-024-SR
1x SD01-025-R`;

describe('AI Quick Match Deck Code System', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('parses and converts a valid community deck code into a SavedAiDeck', () => {
    const { parsed, canApply } = parseAiDeckCode(SUD_HOD_TEXT, catalog);
    expect(canApply).toBe(true);
    expect(parsed.deckName).toBe('สุดโหด');
    expect(parsed.counts).toEqual({ main: 50, life: 5 });

    const saved = toSavedAiDeck(parsed, SUD_HOD_TEXT);
    expect(saved).not.toBeNull();
    expect(saved!.name).toBe('สุดโหด');
    expect(saved!.mainDeck).toHaveLength(50);
    expect(saved!.lifeDeck).toHaveLength(5);
    expect(validateDeck(saved!.mainDeck, saved!.lifeDeck).isValid).toBe(true);
  });

  it('rejects incomplete decks, unknown card codes, and Rulebook v3.2 copy violations', () => {
    const incomplete = parseAiDeckCode('Main Deck\n4x SD01-001-SR', catalog);
    expect(incomplete.canApply).toBe(false);
    expect(toSavedAiDeck(incomplete.parsed, 'Main Deck\n4x SD01-001-SR')).toBeNull();

    const unknownCode = SUD_HOD_TEXT.replace('2x SD01-014-SR', '2x FAKE-9999-SR');
    const withUnknown = parseAiDeckCode(unknownCode, catalog);
    expect(withUnknown.canApply).toBe(false);
    expect(withUnknown.parsed.unknownCodes).toHaveLength(1);
    expect(toSavedAiDeck(withUnknown.parsed, unknownCode)).toBeNull();

    const fiveCopies = SUD_HOD_TEXT.replace('4x SD01-001-SR', '5x SD01-001-SR').replace('2x SD01-014-SR', '1x SD01-014-SR');
    const invalidRule = parseAiDeckCode(fiveCopies, catalog);
    expect(invalidRule.canApply).toBe(false);
    expect(invalidRule.parsed.validation.isValid).toBe(false);
    expect(toSavedAiDeck(invalidRule.parsed, fiveCopies)).toBeNull();
  });

  it('generates a random Rulebook v3.2 legal AI deck whose exported code round-trips cleanly', () => {
    const generated = generateRandomLegalAiDeck(catalog, 'เด็ค AI สุ่มทดสอบ');
    expect(generated).not.toBeNull();
    expect(generated!.mainDeck).toHaveLength(50);
    expect(generated!.lifeDeck).toHaveLength(5);
    expect(validateDeck(generated!.mainDeck, generated!.lifeDeck).isValid).toBe(true);

    const roundTrip = parseAiDeckCode(generated!.rawCode, catalog);
    expect(roundTrip.canApply).toBe(true);
    expect(roundTrip.parsed.deckName).toBe('เด็ค AI สุ่มทดสอบ');
    expect(roundTrip.parsed.counts).toEqual({ main: 50, life: 5 });
  });

  it('uses the custom AI deck for DUEL Quick Match and preserves card conservation', () => {
    const { parsed } = parseAiDeckCode(SUD_HOD_TEXT, catalog);
    const saved = toSavedAiDeck(parsed, SUD_HOD_TEXT)!;

    const aiSide = buildAiQuickMatchSide({
      mode: 'DUEL',
      seatIndex: 0,
      defaultOpponentName: 'ผู้เล่นฝ่ายตรงข้าม (AI Opponent)',
      customAiDeck: saved,
      fallbackSampleCards: sampleCards,
      fallbackStarterMain: starterMain,
      fallbackStarterLife: starterLife,
    });

    expect(aiSide.name).toBe('AI • สุดโหด');
    expect(aiSide.hideHand).toBe(true);
    expect(aiSide.mainDeck).toHaveLength(50);
    expect(aiSide.lifeDeck).toHaveLength(5);

    const game = createLocalMatchState('DUEL', [
      { name: 'You', mainDeck: starterMain, lifeDeck: starterLife },
      aiSide,
    ]);
    const aiPlayer = game.players['player-2'];
    expect(aiPlayer.name).toBe('AI • สุดโหด');
    expect(aiPlayer.deck).toHaveLength(45);
    expect(aiPlayer.hand).toHaveLength(5);
    expect(aiPlayer.hand.every(c => !c.isFaceUp)).toBe(true);
    expect(aiPlayer.lifeDeck).toHaveLength(5);

    const expectedCounts = new Map<string, number>();
    for (const card of saved.mainDeck) {
      expectedCounts.set(card.printId, (expectedCounts.get(card.printId) ?? 0) + 1);
    }
    const actualCounts = new Map<string, number>();
    for (const inst of [...aiPlayer.deck, ...aiPlayer.hand]) {
      actualCounts.set(inst.card.printId, (actualCounts.get(inst.card.printId) ?? 0) + 1);
    }
    expect(actualCounts).toEqual(expectedCounts);
  });

  it('falls back to sample cards when no custom AI deck is set and keeps AD_MUA seat 1+ varied', () => {
    const { parsed } = parseAiDeckCode(SUD_HOD_TEXT, catalog);
    const saved = toSavedAiDeck(parsed, SUD_HOD_TEXT)!;

    const defaultSide = buildAiQuickMatchSide({
      mode: 'DUEL',
      seatIndex: 0,
      defaultOpponentName: 'ผู้เล่นฝ่ายตรงข้าม (AI Opponent)',
      customAiDeck: null,
      fallbackSampleCards: sampleCards,
      fallbackStarterMain: starterMain,
      fallbackStarterLife: starterLife,
    });
    expect(defaultSide.name).toBe('ผู้เล่นฝ่ายตรงข้าม (AI Opponent)');
    expect(defaultSide.mainDeck).toHaveLength(50);
    expect(defaultSide.lifeDeck).toHaveLength(5);

    const adMuaSeat0 = buildAiQuickMatchSide({
      mode: 'AD_MUA',
      seatIndex: 0,
      defaultOpponentName: 'AI ผู้เล่น 2',
      customAiDeck: saved,
      fallbackSampleCards: sampleCards,
      fallbackStarterMain: starterMain,
      fallbackStarterLife: starterLife,
    });
    const adMuaSeat1 = buildAiQuickMatchSide({
      mode: 'AD_MUA',
      seatIndex: 1,
      defaultOpponentName: 'AI ผู้เล่น 2',
      customAiDeck: saved,
      fallbackSampleCards: sampleCards,
      fallbackStarterMain: starterMain,
      fallbackStarterLife: starterLife,
    });
    expect(adMuaSeat0.name).toBe('AI ผู้เล่น 2 (สุดโหด)');
    expect(adMuaSeat1.name).toBe('AI ผู้เล่น 3');
  });

  it('persists, reloads, rejects invalid entries, and clears SavedAiDeck in localStorage', () => {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    };

    const { parsed } = parseAiDeckCode(SUD_HOD_TEXT, catalog);
    const saved = toSavedAiDeck(parsed, SUD_HOD_TEXT)!;
    saveAiDeck(saved);

    const loaded = loadAiDeck();
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('สุดโหด');
    expect(loaded!.mainDeck).toHaveLength(50);
    expect(loaded!.lifeDeck).toHaveLength(5);

    // Corrupted / illegal deck in storage must fail closed.
    store.set('bot_quick_match_ai_deck_v1', JSON.stringify({
      name: 'Invalid',
      rawCode: 'bad',
      mainDeck: saved.mainDeck.slice(0, 10),
      lifeDeck: saved.lifeDeck,
    }));
    expect(loadAiDeck()).toBeNull();

    saveAiDeck(saved);
    expect(loadAiDeck()).not.toBeNull();
    saveAiDeck(null);
    expect(loadAiDeck()).toBeNull();
  });

  it('renders AiDeckModal with live Rulebook v3.2 status and saved-deck shortcuts', () => {
    const { parsed } = parseAiDeckCode(SUD_HOD_TEXT, catalog);
    const saved = toSavedAiDeck(parsed, SUD_HOD_TEXT)!;

    const closedMarkup = renderToStaticMarkup(
      <AiDeckModal
        isOpen={false}
        catalog={catalog}
        currentAiDeck={saved}
        savedDecks={[]}
        onApply={() => {}}
        onResetDefault={() => {}}
        onClose={() => {}}
      />
    );
    expect(closedMarkup).toBe('');

    const openMarkup = renderToStaticMarkup(
      <AiDeckModal
        isOpen={true}
        catalog={catalog}
        currentAiDeck={saved}
        savedDecks={[
          {
            id: 'deck-1',
            name: 'เด็คทดสอบของฉัน',
            createdAt: 1,
            mainDeck: starterMain,
            lifeDeck: starterLife,
          },
        ]}
        onApply={() => {}}
        onResetDefault={() => {}}
        onClose={() => {}}
      />
    );

    expect(openMarkup).toContain('กำหนดรหัสเด็คให้ AI (Quick Match)');
    expect(openMarkup).toContain('Main 50/50');
    expect(openMarkup).toContain('Life 5/5');
    expect(openMarkup).toContain('ai-deck-valid-status');
    expect(openMarkup).toContain('เด็คทดสอบของฉัน');
    expect(openMarkup).toContain('ใช้เด็คค่าเริ่มต้น');
  });
});
