import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import Home from '../src/app/page';
import { DeckMenuView } from '../src/components/deck/DeckMenuView';
import starterDeckData from '../src/engine/starterDeck.json';
import type { SavedDeck } from '../src/engine/authTypes';
import type { Card } from '../src/engine/types';

vi.mock('@clerk/nextjs', () => ({
  useClerk: () => ({ signOut: vi.fn(), openUserProfile: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: false }),
}));

const starterMain = starterDeckData.mainDeck as Card[];
const starterLife = starterDeckData.lifeDeck as Card[];

describe('BotTCG Ruled Notebook Lobby & Organized Deck Menu', () => {
  it('renders the Notebook Paper Lobby with one Active Deck card, Fanmade footer, and zero licensing claims', () => {
    const html = renderToStaticMarkup(<Home />);

    expect(html).toContain('data-testid="lobby-notebook-root"');
    expect(html).toContain('bot-notebook-paper');
    expect(html).toContain('data-testid="lobby-active-deck-card"');
    expect(html).toContain('เด็คเริ่มต้นทางการ');
    expect(html).toContain('50+5 ใบ');
    expect(html).toContain('เปลี่ยนเด็ค');
    expect(html).toContain('เข้าดวลทันที (Quick Match)');
    expect(html).toContain('เด็คฝ่าย AI (เล่นด่วน)');
    expect(html).toContain('ห้องออนไลน์');
    expect(html).toContain('อัดมั่ว 3 คน');
    expect(html).toContain('อัดมั่ว 4 คน');
    expect(html).toContain('จัดเด็ค');
    expect(html).toContain('คลังการ์ด');
    expect(html).toContain('กติกา v3.2');

    // Decluttered Lobby: no inline create-deck "+" button in Lobby
    expect(html).not.toContain('aria-label="สร้างเด็คใหม่"');

    // Fanmade footer & zero false licensing text
    expect(html).toContain('Fanmade by Save • โปรเจกต์แฟนเมดเพื่อความบันเทิง');
    expect(html).toContain('คลังการ์ด 2,014 ใบ');
    expect(html).not.toMatch(/Licensed by|PASULOL|Team YUK|Team YAK/i);
  });

  it('renders DeckMenuView with active indicator, equip buttons, validity badges, and create/edit/copy/delete controls', () => {
    const savedDecks: SavedDeck[] = [
      {
        id: 'deck-valid-active',
        name: 'โหนกระแส Control',
        createdAt: 1000,
        mainDeck: starterMain,
        lifeDeck: starterLife,
      },
      {
        id: 'deck-incomplete',
        name: 'ไมเกรนกำลังจัด',
        createdAt: 2000,
        mainDeck: starterMain.slice(0, 20),
        lifeDeck: starterLife.slice(0, 3),
      },
    ];

    const html = renderToStaticMarkup(
      <DeckMenuView
        decks={savedDecks}
        activeDeckId="deck-valid-active"
        activeDeckName="โหนกระแส Control"
        starterMainDeck={starterMain}
        starterLifeDeck={starterLife}
        isSignedIn
        onBack={() => {}}
        onEquipDeck={() => {}}
        onEquipStarterDeck={() => {}}
        onCreateDeck={() => {}}
        onEditDeck={() => {}}
        onDuplicateDeck={() => {}}
        onDeleteDeck={() => {}}
      />
    );

    expect(html).toContain('data-testid="deck-menu-view"');
    expect(html).toContain('bot-notebook-paper');
    expect(html).toContain('สร้างเด็คใหม่');
    expect(html).toContain('โหนกระแส Control');
    expect(html).toContain('ไมเกรนกำลังจัด');
    expect(html).toContain('Main 50/50');
    expect(html).toContain('LIFE 5/5');
    expect(html).toContain('Main 20/50');
    expect(html).toContain('LIFE 3/5');
    expect(html).toContain('สมบูรณ์');
    expect(html).toContain('ยังไม่ครบ');
    expect(html).toContain('กำลังใช้งาน');
    expect(html).toContain('เลือกใช้เด็คนี้');
    expect(html).toContain('แก้ไข');
    expect(html).toContain('คัดลอก');
    expect(html).toContain('ลบ');
    expect(html).toContain('Fanmade by Save • โปรเจกต์แฟนเมดเพื่อความบันเทิง');
    expect(html).not.toMatch(/Licensed by|PASULOL|Team YUK|Team YAK/i);
  });
});
