import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BackgroundMusicManager,
  LOBBY_BGM_SRC,
  WebAudioManager,
  type HTMLAudioElementLike,
} from '../src/engine/audio';

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function createFakeAudio(src: string, options: { rejectPlay?: boolean } = {}) {
  let rejectNext = Boolean(options.rejectPlay);
  const el: HTMLAudioElementLike & {
    playCalls: number;
    pauseCalls: number;
    allowNextPlay: () => void;
  } = {
    src,
    loop: false,
    volume: 1,
    muted: false,
    paused: true,
    preload: 'auto',
    currentTime: 0,
    playCalls: 0,
    pauseCalls: 0,
    allowNextPlay() {
      rejectNext = false;
    },
    async play() {
      el.playCalls += 1;
      if (rejectNext) {
        throw new Error('NotAllowedError');
      }
      el.paused = false;
    },
    pause() {
      el.pauseCalls += 1;
      el.paused = true;
    },
  };
  return el;
}

describe('Lobby background music manager', () => {
  it('points to the uploaded ALIBI Music MP3 file present under public/', () => {
    expect(LOBBY_BGM_SRC).toBe(
      '/assets/aistudio/ALIBI_Music_-_Come_and_Get_It_Now__Pasulol_Battle_Of_Talingchan__0e71cb27.mp3',
    );
    const assetPath = path.join(process.cwd(), 'public', LOBBY_BGM_SRC.replace(/^\/+/, ''));
    expect(fs.existsSync(assetPath)).toBe(true);
    expect(fs.statSync(assetPath).size).toBeGreaterThan(0);
  });

  it('plays the uploaded track in a loop when active and pauses/resets on match start', async () => {
    const sfx = new WebAudioManager({ storage: createMemoryStorage(), createContext: () => null });
    let audio: ReturnType<typeof createFakeAudio> | null = null;
    const bgm = new BackgroundMusicManager({
      sfxManager: sfx,
      createAudio: (src) => {
        audio = createFakeAudio(src);
        return audio;
      },
      registerGestureUnlock: () => () => {},
    });

    bgm.setActive(true);
    await Promise.resolve();

    expect(audio).not.toBeNull();
    expect(audio!.src).toBe(LOBBY_BGM_SRC);
    expect(audio!.loop).toBe(true);
    expect(audio!.paused).toBe(false);
    expect(audio!.playCalls).toBe(1);

    audio!.currentTime = 42;
    bgm.setActive(false);

    expect(audio!.paused).toBe(true);
    expect(audio!.pauseCalls).toBe(1);
    expect(audio!.currentTime).toBe(0);

    bgm.dispose();
  });

  it('syncs mute toggles with SoundPreferences and global audio mute', async () => {
    const storage = createMemoryStorage();
    const sfx = new WebAudioManager({ storage, createContext: () => null });
    let audio: ReturnType<typeof createFakeAudio> | null = null;
    const bgm = new BackgroundMusicManager({
      sfxManager: sfx,
      createAudio: (src) => {
        audio = createFakeAudio(src);
        return audio;
      },
      registerGestureUnlock: () => () => {},
    });

    bgm.setActive(true);
    await Promise.resolve();
    expect(audio!.paused).toBe(false);
    expect(bgm.isMuted()).toBe(false);

    bgm.toggleMute();
    expect(bgm.isMuted()).toBe(true);
    expect(sfx.getPreferences().bgmMuted).toBe(true);
    expect(audio!.paused).toBe(true);

    bgm.toggleMute();
    await Promise.resolve();
    expect(bgm.isMuted()).toBe(false);
    expect(audio!.paused).toBe(false);

    // Global SFX mute from Playmat also pauses BGM.
    sfx.setPreferences({ muted: true });
    expect(bgm.isMuted()).toBe(true);
    expect(audio!.paused).toBe(true);

    // Toggling lobby music back on unmutes cleanly.
    bgm.toggleMute();
    await Promise.resolve();
    expect(bgm.isMuted()).toBe(false);
    expect(sfx.getPreferences().muted).toBe(false);
    expect(audio!.paused).toBe(false);

    bgm.dispose();
  });

  it('retries cleanly on user gesture when browser autoplay blocks initial playback', async () => {
    const sfx = new WebAudioManager({ storage: createMemoryStorage(), createContext: () => null });
    let audio: ReturnType<typeof createFakeAudio> | null = null;
    let triggerUnlock: (() => void) | null = null;
    const clearSpy = vi.fn();

    const bgm = new BackgroundMusicManager({
      sfxManager: sfx,
      createAudio: (src) => {
        audio = createFakeAudio(src, { rejectPlay: true });
        return audio;
      },
      registerGestureUnlock: (unlock) => {
        triggerUnlock = unlock;
        return clearSpy;
      },
    });

    bgm.setActive(true);
    // Allow the rejected play() promise microtask to settle.
    await new Promise((r) => setTimeout(r, 0));

    expect(audio!.playCalls).toBe(1);
    expect(audio!.paused).toBe(true);
    expect(triggerUnlock).not.toBeNull();

    // User interacts with page -> autoplay succeeds.
    audio!.allowNextPlay();
    triggerUnlock!();
    await Promise.resolve();

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(audio!.playCalls).toBe(2);
    expect(audio!.paused).toBe(false);

    bgm.dispose();
  });

  it('uses a gentle default volume, migrates legacy 0.35 default, and updates live via setVolume', async () => {
    const storage = createMemoryStorage({
      bot_sound_prefs_v1: JSON.stringify({
        muted: false,
        volume: 0.55,
        bgmMuted: false,
        bgmVolume: 0.35,
      }),
    });
    const sfx = new WebAudioManager({ storage, createContext: () => null });
    let audio: ReturnType<typeof createFakeAudio> | null = null;
    const bgm = new BackgroundMusicManager({
      sfxManager: sfx,
      createAudio: (src) => {
        audio = createFakeAudio(src);
        return audio;
      },
      registerGestureUnlock: () => () => {},
    });

    bgm.setActive(true);
    await Promise.resolve();

    expect(bgm.getVolume()).toBe(0.25);
    expect(audio!.volume).toBeLessThanOrEqual(0.1);
    expect(audio!.volume).toBeGreaterThan(0);

    bgm.setVolume(0);
    expect(bgm.isMuted()).toBe(true);
    expect(audio!.paused).toBe(true);

    bgm.setVolume(0.5);
    await Promise.resolve();
    expect(bgm.isMuted()).toBe(false);
    expect(bgm.getVolume()).toBe(0.5);
    expect(audio!.paused).toBe(false);
    expect(audio!.volume).toBeGreaterThan(0.15);
    expect(audio!.volume).toBeLessThan(0.3);
    expect(sfx.getPreferences().bgmVolumeCustomized).toBe(true);

    bgm.dispose();
  });
});

