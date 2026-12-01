import { describe, expect, it } from 'vitest';
import { analyzeDeckBalance } from '../src/engine/deckAnalytics';
import {
  buildRoomInviteUrl,
  decodeNetMessage,
  encodeNetMessage,
  parseRoomCodeFromSearch,
} from '../src/engine/multiplayer';
import { KEYWORD_GLOSSARY, RULEBOOK_SECTIONS } from '../src/engine/rulebookData';
import type { Card } from '../src/engine/types';
import starterDeckData from '../src/engine/starterDeck.json';

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'TEST-001',
    name: 'Test Card',
    type: 'Avatar',
    soi: 1,
    cost: 1,
    gem: 1,
    power: 1000,
    color: 'แดง',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: 'https://example.com/card.png',
    ...overrides,
  };
}

describe('Deck Analytics', () => {
  it('computes cost buckets, type counts, GEM breakdown, and averages on starter deck', () => {
    const main = starterDeckData.mainDeck as Card[];
    const life = starterDeckData.lifeDeck as Card[];
    const summary = analyzeDeckBalance(main, life);

    expect(summary.mainCount).toBe(50);
    expect(summary.lifeCount).toBe(5);
    expect(summary.costBuckets).toHaveLength(7);
    expect(summary.costBuckets.reduce((sum, b) => sum + b.count, 0)).toBe(
      summary.typeCounts.Avatar + summary.typeCounts.Construct
    );
    expect(summary.typeCounts.Avatar + summary.typeCounts.Magic + summary.typeCounts.Construct + summary.typeCounts.Other).toBe(50);
    expect(summary.gemBreakdown.gem0 + summary.gemBreakdown.gem1 + summary.gemBreakdown.gem2Plus).toBe(50);
    expect(summary.advice.length).toBeGreaterThan(0);
  });

  it('warns when GEM 0 exceeds 28% or Avatar ratio is low', () => {
    const skewedDeck: Card[] = [
      ...Array.from({ length: 18 }, (_, i) => makeCard({ printId: `M-${i}`, type: 'Magic', cost: 4, gem: 0, power: undefined })),
      ...Array.from({ length: 6 }, (_, i) => makeCard({ printId: `A-${i}`, type: 'Avatar', cost: 4, gem: 1, power: 1500 })),
    ];
    const summary = analyzeDeckBalance(skewedDeck, []);

    expect(summary.gemBreakdown.gem0).toBe(18);
    expect(summary.advice.some(a => a.includes('GEM 0'))).toBe(true);
    expect(summary.advice.some(a => a.includes('Avatar'))).toBe(true);
    expect(summary.advice.some(a => a.includes('ค่าร่ายเฉลี่ย'))).toBe(true);
  });
});

describe('Multiplayer Invite & Social NetMessages', () => {
  it('parses valid ?room= query parameters and builds invite URLs', () => {
    expect(parseRoomCodeFromSearch('?room=bot-ab12')).toBe('BOT-AB12');
    expect(parseRoomCodeFromSearch('?foo=1&room=bot-xyz99')).toBe('BOT-XYZ99');
    expect(parseRoomCodeFromSearch('?room=AB12')).toBe('');
    expect(parseRoomCodeFromSearch('?room=invalid')).toBe('');
    expect(parseRoomCodeFromSearch('')).toBe('');
    expect(buildRoomInviteUrl('bot-xy99', 'https://talingchan.app')).toBe('https://talingchan.app/?room=BOT-XY99');
  });

  it('encodes and decodes EMOTE, REMATCH_REQUEST, and REMATCH_START messages safely', () => {
    const emoteRaw = encodeNetMessage({
      type: 'EMOTE',
      senderId: 'player-2',
      senderName: 'เพื่อนรัก',
      emoteId: 'gg',
      text: 'ดีมาก!',
      sentAt: 1700000000000,
    });
    const decodedEmote = decodeNetMessage(emoteRaw);
    expect(decodedEmote?.type).toBe('EMOTE');
    if (decodedEmote?.type === 'EMOTE') {
      expect(decodedEmote.senderName).toBe('เพื่อนรัก');
      expect(decodedEmote.text).toBe('ดีมาก!');
    }

    expect(decodeNetMessage({ type: 'EMOTE', senderId: 'p1', senderName: 'P1', emoteId: 'gg', text: '', sentAt: 1 })).toBeNull();

    const rematchReq = decodeNetMessage(
      encodeNetMessage({ type: 'REMATCH_REQUEST', playerId: 'player-2', playerName: 'Guest' }),
    );
    expect(rematchReq).toEqual({ type: 'REMATCH_REQUEST', playerId: 'player-2', playerName: 'Guest' });

    const rematchStart = decodeNetMessage(
      encodeNetMessage({ type: 'REMATCH_START', state: { id: 'rematch-1' } as never }),
    );
    expect(rematchStart?.type).toBe('REMATCH_START');
  });
});

describe('In-App Rulebook Data', () => {
  it('provides official rule sections and keyword glossary entries', () => {
    expect(RULEBOOK_SECTIONS.length).toBeGreaterThanOrEqual(4);
    expect(KEYWORD_GLOSSARY.some(k => k.keyword.includes('จุติ'))).toBe(true);
    expect(KEYWORD_GLOSSARY.some(k => k.keyword.includes('โล่มนุษย์'))).toBe(true);
  });
});
