import { dispatchGameEvents, subscribeGameEvents, type GameEvent, type GameEventHandler } from './gameEvents';

export type SoundEffectType =
  | 'tap'
  | 'draw'
  | 'summon'
  | 'magic'
  | 'attack'
  | 'damage'
  | 'death'
  | 'life_break'
  | 'shield'
  | 'turn'
  | 'reaction'
  | 'emote'
  | 'victory'
  | 'defeat';

export interface SoundPreferences {
  muted: boolean;
  volume: number;
  bgmMuted: boolean;
  bgmVolume: number;
  bgmVolumeCustomized?: boolean;
}

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
  linearRampToValueAtTime?(value: number, endTime: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: AudioNodeLike): unknown;
  disconnect?(): unknown;
}

export interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}

export interface OscillatorNodeLike extends AudioNodeLike {
  type: OscillatorType;
  frequency: AudioParamLike;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface BiquadFilterNodeLike extends AudioNodeLike {
  type: BiquadFilterType;
  frequency: AudioParamLike;
}

export interface AudioBufferLike {
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceNodeLike extends AudioNodeLike {
  buffer: AudioBufferLike | null;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: AudioContextState | string;
  readonly sampleRate?: number;
  readonly destination: AudioNodeLike;
  resume(): Promise<void>;
  close?(): Promise<void>;
  createOscillator(): OscillatorNodeLike;
  createGain(): GainNodeLike;
  createBiquadFilter?(): BiquadFilterNodeLike;
  createBuffer?(numberOfChannels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource?(): AudioBufferSourceNodeLike;
}

export interface AudioManagerOptions {
  createContext?: () => AudioContextLike | null;
  storage?: Storage | null;
  cooldownMs?: number;
  now?: () => number;
}

interface ToneSpec {
  freq: number;
  freqEnd?: number;
  type?: OscillatorType;
  delay?: number;
  duration: number;
  gain: number;
}

interface NoiseSpec {
  delay?: number;
  duration: number;
  gain: number;
  filterType?: BiquadFilterType;
  filterFreq?: number;
}

export const LOBBY_BGM_SRC =
  '/assets/aistudio/ALIBI_Music_-_Come_and_Get_It_Now__Pasulol_Battle_Of_Talingchan__0e71cb27.mp3';

const LEGACY_DEFAULT_BGM_VOLUME = 0.35;
const SOUND_PREFS_KEY = 'bot_sound_prefs_v1';
const DEFAULT_PREFS: SoundPreferences = {
  muted: false,
  volume: 0.55,
  bgmMuted: false,
  bgmVolume: 0.25,
};
const MAX_SEEN_EVENT_IDS = 512;
const DEFAULT_COOLDOWN_MS = 30;

function resolveBrowserStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function defaultCreateAudioContext(): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    return new AudioCtx() as unknown as AudioContextLike;
  } catch {
    return null;
  }
}

function clampVolume(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

/** Pure mapper translating battle engine `GameEvent` payloads into sound effects. */
export function mapGameEventToSound(event: GameEvent, viewerId?: string): SoundEffectType | null {
  switch (event.type) {
    case 'ATTACK_DECLARED':
      return 'attack';
    case 'CARD_DRAWN':
      return 'draw';
    case 'AVATAR_DESTROYED':
    case 'TOKEN_DESTROYED':
      return 'death';
    case 'DAMAGE_DEALT':
    case 'DAMAGE_TAKEN':
      return 'damage';
    case 'LIFE_REVEALED':
      return 'life_break';
    case 'AVATAR_SUMMONED':
    case 'CONSTRUCT_ENTERED':
    case 'TOKEN_CREATED':
      return 'summon';
    case 'MAGIC_PLAYED':
      return 'magic';
    case 'PREVENTION_APPLIED':
      return 'shield';
    case 'TURN_STARTED':
      return 'turn';
    case 'PLAYER_DECKED_OUT':
      return viewerId && event.playerId === viewerId ? 'defeat' : 'victory';
    default:
      return null;
  }
}

/**
 * Web Audio API sound effect manager for Battle of Talingchan Online.
 * Synthesizes crisp, zero-asset SFX and subscribes cleanly to engine GameEvents.
 */
export class WebAudioManager {
  private readonly createContextFn: () => AudioContextLike | null;
  private readonly customStorage?: Storage | null;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;

  private ctx: AudioContextLike | null = null;
  private masterGain: GainNodeLike | null = null;
  private cachedPrefs: SoundPreferences | null = null;
  private viewerId?: string;
  private seenEventIds = new Set<string>();
  private lastPlayedAt = new Map<SoundEffectType, number>();
  private prefListeners = new Set<(prefs: SoundPreferences) => void>();

  constructor(options: AudioManagerOptions = {}) {
    this.createContextFn = options.createContext ?? defaultCreateAudioContext;
    this.customStorage = options.storage;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private getStorage(): Storage | null {
    return this.customStorage !== undefined ? this.customStorage : resolveBrowserStorage();
  }

  setViewerId(viewerId?: string): void {
    this.viewerId = viewerId;
  }

  subscribePreferences(listener: (prefs: SoundPreferences) => void): () => void {
    this.prefListeners.add(listener);
    return () => {
      this.prefListeners.delete(listener);
    };
  }

  getPreferences(): SoundPreferences {
    if (this.cachedPrefs) return this.cachedPrefs;
    const storage = this.getStorage();
    if (!storage) return DEFAULT_PREFS;
    try {
      const raw = storage.getItem(SOUND_PREFS_KEY);
      if (!raw) {
        this.cachedPrefs = DEFAULT_PREFS;
        return this.cachedPrefs;
      }
      const parsed = JSON.parse(raw) as Partial<SoundPreferences>;
      const hasCustomBgmVolume = parsed.bgmVolumeCustomized === true;
      const rawBgmVolume =
        !hasCustomBgmVolume && parsed.bgmVolume === LEGACY_DEFAULT_BGM_VOLUME
          ? DEFAULT_PREFS.bgmVolume
          : parsed.bgmVolume;
      this.cachedPrefs = {
        muted: typeof parsed.muted === 'boolean' ? parsed.muted : DEFAULT_PREFS.muted,
        volume: clampVolume(parsed.volume, DEFAULT_PREFS.volume),
        bgmMuted: typeof parsed.bgmMuted === 'boolean' ? parsed.bgmMuted : DEFAULT_PREFS.bgmMuted,
        bgmVolume: clampVolume(rawBgmVolume, DEFAULT_PREFS.bgmVolume),
        ...(hasCustomBgmVolume ? { bgmVolumeCustomized: true } : {}),
      };
      return this.cachedPrefs;
    } catch {
      this.cachedPrefs = DEFAULT_PREFS;
      return this.cachedPrefs;
    }
  }

  setPreferences(next: Partial<SoundPreferences>): SoundPreferences {
    const prev = this.getPreferences();
    const merged: SoundPreferences = {
      ...prev,
      ...next,
    };
    merged.volume = clampVolume(merged.volume, DEFAULT_PREFS.volume);
    merged.bgmVolume = clampVolume(merged.bgmVolume, DEFAULT_PREFS.bgmVolume);
    if (next.bgmVolume !== undefined && next.bgmVolumeCustomized === undefined) {
      merged.bgmVolumeCustomized = true;
    }
    this.cachedPrefs = merged;
    const storage = this.getStorage();
    if (storage) {
      try {
        storage.setItem(SOUND_PREFS_KEY, JSON.stringify(merged));
      } catch {
        // Ignore storage quota/private browsing errors.
      }
    }
    this.syncMasterGain();
    for (const listener of this.prefListeners) {
      listener(merged);
    }
    return merged;
  }

  private getAudioContext(): AudioContextLike | null {
    if (!this.ctx) {
      this.ctx = this.createContextFn();
      if (!this.ctx) return null;
      try {
        this.masterGain = this.ctx.createGain();
        this.masterGain.connect(this.ctx.destination);
        this.syncMasterGain();
      } catch {
        this.masterGain = null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private syncMasterGain(): void {
    if (!this.masterGain || !this.ctx) return;
    const prefs = this.getPreferences();
    const target = prefs.muted ? 0 : prefs.volume;
    try {
      this.masterGain.gain.setValueAtTime(target, this.ctx.currentTime);
    } catch {
      this.masterGain.gain.value = target;
    }
  }

  async unlock(): Promise<boolean> {
    const ctx = this.getAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    return true;
  }

  private playTone(ctx: AudioContextLike, spec: ToneSpec): void {
    const start = ctx.currentTime + (spec.delay ?? 0);
    const stop = start + spec.duration;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    const targetNode = this.masterGain ?? ctx.destination;

    osc.type = spec.type ?? 'triangle';
    osc.frequency.setValueAtTime(spec.freq, start);
    if (spec.freqEnd !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, spec.freqEnd), stop);
    }

    const scale = this.masterGain ? 1 : this.getPreferences().volume;
    const peak = Math.max(0.001, spec.gain * scale);
    amp.gain.setValueAtTime(0.0001, start);
    amp.gain.exponentialRampToValueAtTime(peak, start + Math.min(0.02, spec.duration * 0.25));
    amp.gain.exponentialRampToValueAtTime(0.0001, stop);

    osc.connect(amp);
    amp.connect(targetNode);
    osc.start(start);
    osc.stop(stop + 0.01);
  }

  private playNoise(ctx: AudioContextLike, spec: NoiseSpec): void {
    if (!ctx.createBuffer || !ctx.createBufferSource) return;
    const sampleRate = ctx.sampleRate ?? 44100;
    const frameCount = Math.max(1, Math.floor(sampleRate * spec.duration));
    const buffer = ctx.createBuffer(1, frameCount, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < frameCount; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }

    const start = ctx.currentTime + (spec.delay ?? 0);
    const stop = start + spec.duration;
    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const amp = ctx.createGain();
    const scale = this.masterGain ? 1 : this.getPreferences().volume;
    const peak = Math.max(0.001, spec.gain * scale);
    amp.gain.setValueAtTime(peak, start);
    amp.gain.exponentialRampToValueAtTime(0.0001, stop);

    const targetNode = this.masterGain ?? ctx.destination;
    if (ctx.createBiquadFilter) {
      const filter = ctx.createBiquadFilter();
      filter.type = spec.filterType ?? 'bandpass';
      filter.frequency.setValueAtTime(spec.filterFreq ?? 1200, start);
      source.connect(filter);
      filter.connect(amp);
    } else {
      source.connect(amp);
    }
    amp.connect(targetNode);
    source.start(start);
    source.stop(stop + 0.01);
  }

  /** Synthesizes and plays one named sound effect. Returns true when scheduled. */
  play(effect: SoundEffectType): boolean {
    const prefs = this.getPreferences();
    if (prefs.muted || prefs.volume <= 0.01) return false;

    const now = this.nowFn();
    const lastAt = this.lastPlayedAt.get(effect);
    if (this.cooldownMs > 0 && lastAt !== undefined && now - lastAt < this.cooldownMs) {
      return false;
    }

    const ctx = this.getAudioContext();
    if (!ctx) return false;

    this.lastPlayedAt.set(effect, now);
    this.syncMasterGain();

    switch (effect) {
      case 'tap':
        this.playTone(ctx, { freq: 520, freqEnd: 640, type: 'sine', duration: 0.055, gain: 0.14 });
        break;
      case 'draw':
        this.playTone(ctx, { freq: 340, freqEnd: 580, type: 'triangle', duration: 0.11, gain: 0.2 });
        this.playNoise(ctx, { duration: 0.07, gain: 0.08, filterType: 'highpass', filterFreq: 2200 });
        break;
      case 'summon':
        this.playTone(ctx, { freq: 140, freqEnd: 85, type: 'triangle', duration: 0.16, gain: 0.32 });
        this.playTone(ctx, { freq: 440, freqEnd: 554, type: 'sine', delay: 0.05, duration: 0.16, gain: 0.18 });
        break;
      case 'magic':
        this.playTone(ctx, { freq: 523.25, type: 'sine', duration: 0.12, gain: 0.18 });
        this.playTone(ctx, { freq: 659.25, type: 'sine', delay: 0.06, duration: 0.14, gain: 0.18 });
        this.playTone(ctx, { freq: 783.99, type: 'triangle', delay: 0.12, duration: 0.2, gain: 0.2 });
        break;
      case 'attack':
        this.playTone(ctx, { freq: 320, freqEnd: 110, type: 'sawtooth', duration: 0.16, gain: 0.22 });
        this.playTone(ctx, { freq: 620, freqEnd: 240, type: 'triangle', delay: 0.03, duration: 0.13, gain: 0.2 });
        this.playNoise(ctx, { duration: 0.09, gain: 0.12, filterType: 'bandpass', filterFreq: 1800 });
        break;
      case 'damage':
        this.playTone(ctx, { freq: 130, freqEnd: 48, type: 'sawtooth', duration: 0.2, gain: 0.28 });
        this.playTone(ctx, { freq: 210, freqEnd: 75, type: 'square', delay: 0.02, duration: 0.14, gain: 0.12 });
        this.playNoise(ctx, { duration: 0.11, gain: 0.15, filterType: 'lowpass', filterFreq: 700 });
        break;
      case 'death':
        this.playTone(ctx, { freq: 240, freqEnd: 42, type: 'sawtooth', duration: 0.28, gain: 0.3 });
        this.playTone(ctx, { freq: 165, freqEnd: 55, type: 'triangle', delay: 0.04, duration: 0.26, gain: 0.24 });
        this.playNoise(ctx, { duration: 0.22, gain: 0.18, filterType: 'lowpass', filterFreq: 950 });
        break;
      case 'life_break':
        this.playTone(ctx, { freq: 180, freqEnd: 60, type: 'sawtooth', duration: 0.26, gain: 0.3 });
        this.playTone(ctx, { freq: 880, freqEnd: 392, type: 'triangle', delay: 0.04, duration: 0.24, gain: 0.22 });
        this.playNoise(ctx, { duration: 0.14, gain: 0.16, filterType: 'highpass', filterFreq: 1600 });
        break;
      case 'shield':
        this.playTone(ctx, { freq: 660, freqEnd: 990, type: 'triangle', duration: 0.1, gain: 0.2 });
        this.playTone(ctx, { freq: 1180, type: 'sine', delay: 0.04, duration: 0.14, gain: 0.15 });
        break;
      case 'turn':
        this.playTone(ctx, { freq: 587.33, type: 'sine', duration: 0.14, gain: 0.18 });
        this.playTone(ctx, { freq: 880, type: 'sine', delay: 0.08, duration: 0.2, gain: 0.2 });
        break;
      case 'reaction':
        this.playTone(ctx, { freq: 740, type: 'triangle', duration: 0.09, gain: 0.22 });
        this.playTone(ctx, { freq: 987.77, type: 'triangle', delay: 0.1, duration: 0.14, gain: 0.24 });
        break;
      case 'emote':
        this.playTone(ctx, { freq: 660, freqEnd: 880, type: 'sine', duration: 0.11, gain: 0.16 });
        break;
      case 'victory':
        this.playTone(ctx, { freq: 523.25, type: 'triangle', duration: 0.16, gain: 0.22 });
        this.playTone(ctx, { freq: 659.25, type: 'triangle', delay: 0.1, duration: 0.16, gain: 0.22 });
        this.playTone(ctx, { freq: 783.99, type: 'triangle', delay: 0.2, duration: 0.18, gain: 0.24 });
        this.playTone(ctx, { freq: 1046.5, type: 'sine', delay: 0.3, duration: 0.36, gain: 0.26 });
        break;
      case 'defeat':
        this.playTone(ctx, { freq: 392, type: 'triangle', duration: 0.2, gain: 0.2 });
        this.playTone(ctx, { freq: 349.23, type: 'triangle', delay: 0.16, duration: 0.2, gain: 0.18 });
        this.playTone(ctx, { freq: 293.66, type: 'sine', delay: 0.32, duration: 0.35, gain: 0.2 });
        break;
    }

    return true;
  }

  /**
   * Maps and plays one engine `GameEvent`, deduplicating by `eventId` so
   * replays, React re-renders, or multiplayer SYNC frames never double-trigger.
   */
  handleGameEvent(event: GameEvent, viewerId = this.viewerId): SoundEffectType | null {
    if (event.eventId) {
      if (this.seenEventIds.has(event.eventId)) return null;
      this.seenEventIds.add(event.eventId);
      if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
        const oldest = this.seenEventIds.values().next().value;
        if (oldest !== undefined) this.seenEventIds.delete(oldest);
      }
    }
    const effect = mapGameEventToSound(event, viewerId);
    if (!effect) return null;
    return this.play(effect) ? effect : null;
  }

  handleGameEvents(events: readonly GameEvent[], viewerId = this.viewerId): SoundEffectType[] {
    const played: SoundEffectType[] = [];
    for (const event of events) {
      const result = this.handleGameEvent(event, viewerId);
      if (result) played.push(result);
    }
    return played;
  }

  createGameEventHandler(viewerId?: string): GameEventHandler {
    return (event: GameEvent) => {
      this.handleGameEvent(event, viewerId ?? this.viewerId);
    };
  }

  markEventIdsSeen(events: readonly GameEvent[]): void {
    for (const event of events) {
      if (!event.eventId) continue;
      this.seenEventIds.add(event.eventId);
      if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
        const oldest = this.seenEventIds.values().next().value;
        if (oldest !== undefined) this.seenEventIds.delete(oldest);
      }
    }
  }

  dispose(): void {
    if (this.ctx?.close) {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.masterGain = null;
  }

  resetForTesting(): void {
    this.dispose();
    this.cachedPrefs = null;
    this.viewerId = undefined;
    this.seenEventIds.clear();
    this.lastPlayedAt.clear();
    this.prefListeners.clear();
  }
}

export const audioManager = new WebAudioManager();

export function getSoundPreferences(): SoundPreferences {
  return audioManager.getPreferences();
}

export function setSoundPreferences(next: Partial<SoundPreferences>): SoundPreferences {
  return audioManager.setPreferences(next);
}

export function playGameSfx(sfx: SoundEffectType): boolean {
  return audioManager.play(sfx);
}

/**
 * Subscribes `audioManager` to live battle engine `GameEvent` dispatches
 * and returns a cleanup function that detaches both the event listener and
 * browser gesture audio unlock listeners.
 */
export function attachBattleAudioSubscriber(viewerId?: string, manager: WebAudioManager = audioManager): () => void {
  manager.setViewerId(viewerId);
  const handler = manager.createGameEventHandler(viewerId);
  const unsubscribeEvents = subscribeGameEvents(handler);

  if (typeof window === 'undefined') {
    return unsubscribeEvents;
  }

  const unlockOnGesture = () => {
    void manager.unlock();
    window.removeEventListener('pointerdown', unlockOnGesture);
    window.removeEventListener('keydown', unlockOnGesture);
  };
  window.addEventListener('pointerdown', unlockOnGesture, { passive: true });
  window.addEventListener('keydown', unlockOnGesture, { passive: true });

  return () => {
    unsubscribeEvents();
    window.removeEventListener('pointerdown', unlockOnGesture);
    window.removeEventListener('keydown', unlockOnGesture);
  };
}

/** Convenience helper to dispatch a batch of GameEvents directly to the audio manager. */
export function dispatchAudioForEvents(
  events: readonly GameEvent[],
  viewerId?: string,
  manager: WebAudioManager = audioManager,
): void {
  dispatchGameEvents(events, [manager.createGameEventHandler(viewerId)]);
}

export interface HTMLAudioElementLike {
  src: string;
  loop: boolean;
  volume: number;
  muted: boolean;
  paused: boolean;
  preload?: string;
  currentTime: number;
  play(): Promise<void>;
  pause(): void;
}

export interface BackgroundMusicOptions {
  src?: string;
  createAudio?: (src: string) => HTMLAudioElementLike | null;
  sfxManager?: WebAudioManager;
  registerGestureUnlock?: (unlock: () => void) => () => void;
}

function defaultCreateHtmlAudio(src: string): HTMLAudioElementLike | null {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  try {
    const el = new Audio(src);
    el.loop = true;
    el.preload = 'auto';
    return el as unknown as HTMLAudioElementLike;
  } catch {
    return null;
  }
}

function defaultRegisterGestureUnlock(unlock: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => unlock();
  window.addEventListener('pointerdown', handler, { passive: true });
  window.addEventListener('keydown', handler, { passive: true });
  return () => {
    window.removeEventListener('pointerdown', handler);
    window.removeEventListener('keydown', handler);
  };
}

/**
 * Looping background music controller for non-match screens (Home, Lobby, Deck Builder, Library).
 * Automatically syncs with `SoundPreferences`, pauses when entering a match, and unlocks cleanly
 * after browser autoplay blocks upon the user's next pointer/keyboard gesture.
 */
export class BackgroundMusicManager {
  private readonly src: string;
  private readonly createAudioFn: (src: string) => HTMLAudioElementLike | null;
  private readonly sfxManager: WebAudioManager;
  private readonly registerUnlockFn: (unlock: () => void) => () => void;

  private audio: HTMLAudioElementLike | null = null;
  private active = false;
  private unsubscribePrefs: (() => void) | null = null;
  private clearGestureUnlock: (() => void) | null = null;
  private handleVisibilityChange: (() => void) | null = null;
  private handlePageHide: (() => void) | null = null;

  constructor(options: BackgroundMusicOptions = {}) {
    this.src = options.src ?? LOBBY_BGM_SRC;
    this.createAudioFn = options.createAudio ?? defaultCreateHtmlAudio;
    this.sfxManager = options.sfxManager ?? audioManager;
    this.registerUnlockFn = options.registerGestureUnlock ?? defaultRegisterGestureUnlock;
  }

  private ensurePrefSubscription(): void {
    if (this.unsubscribePrefs) return;
    this.unsubscribePrefs = this.sfxManager.subscribePreferences(() => {
      this.syncPlayback();
    });
  }

  private ensureAudio(): HTMLAudioElementLike | null {
    if (!this.audio) {
      this.audio = this.createAudioFn(this.src);
      if (!this.audio) return null;
      this.audio.loop = true;
      if (this.audio.src !== this.src) {
        this.audio.src = this.src;
      }
    }
    return this.audio;
  }

  private disarmGestureUnlock(): void {
    if (this.clearGestureUnlock) {
      this.clearGestureUnlock();
      this.clearGestureUnlock = null;
    }
  }

  private armGestureUnlock(): void {
    if (this.clearGestureUnlock) return;
    this.clearGestureUnlock = this.registerUnlockFn(() => {
      this.disarmGestureUnlock();
      this.syncPlayback();
    });
  }

  isMuted(): boolean {
    const prefs = this.sfxManager.getPreferences();
    return prefs.muted || prefs.bgmMuted || prefs.bgmVolume <= 0.01;
  }

  isActive(): boolean {
    return this.active;
  }

  setActive(active: boolean): void {
    this.ensurePrefSubscription();
    if (this.active === active && this.audio) {
      this.syncPlayback();
      return;
    }
    this.active = active;
    if (!active) {
      this.detachLifecycleListeners();
      this.pause(true);
      return;
    }
    this.attachLifecycleListeners();
    this.syncPlayback();
  }

  /**
   * Music belongs to the app: pause it whenever the page is hidden (tab
   * switch, app switch, or the PWA being backgrounded) and resume through
   * `syncPlayback` when the user comes back.
   */
  private attachLifecycleListeners(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (this.handleVisibilityChange) return;
    this.handleVisibilityChange = () => {
      if (document.hidden) {
        this.pauseForBackground();
      } else {
        this.syncPlayback();
      }
    };
    this.handlePageHide = () => this.pauseForBackground();
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('pagehide', this.handlePageHide);
  }

  private detachLifecycleListeners(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (this.handleVisibilityChange) {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
      this.handleVisibilityChange = null;
    }
    if (this.handlePageHide) {
      window.removeEventListener('pagehide', this.handlePageHide);
      this.handlePageHide = null;
    }
  }

  /** Pauses without resetting the position so returning resumes the track. */
  private pauseForBackground(): void {
    if (this.audio && !this.audio.paused) {
      this.audio.pause();
    }
  }

  getVolume(): number {
    return this.sfxManager.getPreferences().bgmVolume;
  }

  setVolume(volume: number): SoundPreferences {
    const clamped = clampVolume(volume, DEFAULT_PREFS.bgmVolume);
    return this.sfxManager.setPreferences({
      bgmVolume: clamped,
      bgmVolumeCustomized: true,
      ...(clamped <= 0.01 ? { bgmMuted: true } : { bgmMuted: false, muted: false }),
    });
  }

  toggleMute(): SoundPreferences {
    const prefs = this.sfxManager.getPreferences();
    if (prefs.muted) {
      return this.sfxManager.setPreferences({ muted: false, bgmMuted: false });
    }
    return this.sfxManager.setPreferences({ bgmMuted: !prefs.bgmMuted });
  }

  syncPlayback(): void {
    const prefs = this.sfxManager.getPreferences();
    const shouldPlay = this.active && !prefs.muted && !prefs.bgmMuted && prefs.bgmVolume > 0.01;

    if (!shouldPlay) {
      this.disarmGestureUnlock();
      if (this.audio && !this.audio.paused) {
        this.audio.pause();
      }
      if (this.audio) {
        this.audio.muted = prefs.muted || prefs.bgmMuted;
      }
      return;
    }

    const audio = this.ensureAudio();
    if (!audio) return;

    audio.loop = true;
    audio.muted = false;
    // Perceptual curve keeps commercial MP3 background music gentle relative to game SFX.
    audio.volume = Math.max(0, Math.min(1, Math.pow(prefs.bgmVolume, 1.6) * 0.65));

    if (!audio.paused) return;

    try {
      const result = audio.play();
      if (result && typeof result.then === 'function') {
        void result
          .then(() => {
            this.disarmGestureUnlock();
          })
          .catch(() => {
            if (this.active && !this.isMuted()) {
              this.armGestureUnlock();
            }
          });
      } else {
        this.disarmGestureUnlock();
      }
    } catch {
      if (this.active && !this.isMuted()) {
        this.armGestureUnlock();
      }
    }
  }

  pause(resetTime = false): void {
    this.disarmGestureUnlock();
    if (!this.audio) return;
    if (!this.audio.paused) {
      this.audio.pause();
    }
    if (resetTime) {
      try {
        this.audio.currentTime = 0;
      } catch {
        // Ignore media elements not yet seekable.
      }
    }
  }

  dispose(): void {
    this.active = false;
    this.detachLifecycleListeners();
    this.pause(true);
    if (this.unsubscribePrefs) {
      this.unsubscribePrefs();
      this.unsubscribePrefs = null;
    }
    this.audio = null;
  }

  resetForTesting(): void {
    this.dispose();
  }
}

export const lobbyMusicManager = new BackgroundMusicManager();

export function subscribeSoundPreferences(listener: (prefs: SoundPreferences) => void): () => void {
  return audioManager.subscribePreferences(listener);
}
