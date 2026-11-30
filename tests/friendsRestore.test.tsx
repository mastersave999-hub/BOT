import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import Home from '../src/app/page';
import { FriendsScreen } from '../src/components/friends/FriendsScreen';
import { MatchmakingLobby } from '../src/components/lobby/MatchmakingLobby';
import starterDeckData from '../src/engine/starterDeck.json';
import type { Card, GameState } from '../src/engine/types';

vi.mock('@clerk/nextjs', () => ({
  useClerk: () => ({ signOut: vi.fn(), openUserProfile: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: false }),
}));

describe('Friends & Room Invite system wiring', () => {
  it('renders Friends navigation button on Home screen', () => {
    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain('เพื่อน');
    expect(html).toContain('เพื่อน (แอดเพื่อน / คำขอ / เชิญเข้าห้อง)');
  });

  it('renders FriendsScreen add-friend form for signed-in users and sign-in notice for guests', () => {
    const guestHtml = renderToStaticMarkup(<FriendsScreen user={null} onBack={() => {}} />);
    expect(guestHtml).toContain('ต้องเข้าสู่ระบบก่อนจึงจะเพิ่มเพื่อนและส่งคำเชิญเข้าห้องได้');

    const userHtml = renderToStaticMarkup(
      <FriendsScreen
        user={{ id: 'u1', username: 'talingchan', avatarUrl: null }}
        onBack={() => {}}
      />
    );
    expect(userHtml).toContain('เพิ่มเพื่อนด้วยชื่อผู้เล่น');
    expect(userHtml).toContain('เพิ่ม');
  });

  it('renders Friends shortcut inside MatchmakingLobby when onOpenFriends is passed', () => {
    const html = renderToStaticMarkup(
      <MatchmakingLobby
        onBack={() => {}}
        onOpenFriends={() => {}}
        user={{ id: 'u1', username: 'talingchan', avatarUrl: null }}
        defaultPlayerName="talingchan"
        localDeck={{
          mainDeck: starterDeckData.mainDeck as Card[],
          lifeDeck: starterDeckData.lifeDeck as Card[],
        }}
        buildState={() => ({} as GameState)}
        onMatchReady={() => {}}
      />
    );
    expect(html).toContain('เพื่อน');
    expect(html).toContain('ระบบจับคู่');
  });
});
