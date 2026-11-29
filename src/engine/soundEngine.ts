export type GameSfxType =
  | 'tap'
  | 'draw'
  | 'summon'
  | 'magic'
  | 'attack'
  | 'damage'
  | 'life_break'
  | 'turn'
  | 'reaction'
  | 'emote'
  | 'victory'
  | 'defeat';

export interface SoundPreferences {
  muted: boolean;
  volume: number;
}

const SOUND_PREFS_KEY = 'bot_sound_prefs_v1';
const DEFAULT_PREFS: SoundPreferences = { muted: false, volume: 0.55 };

let sharedAudioContext: AudioContext | null = null;
let cachedPrefs: SoundPreferences | null = null;

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getSoundPreferences(): SoundPreferences {
  if (cachedPrefs) return cachedPrefs;
  const storage = getStorage();
  if (!storage) return DEFAULT_PREFS;
  try {
    const raw = storage.getItem(SOUND_PREFS_KEY);
    if (!raw) {
      cachedPrefs = DEFAULT_PREFS;
      return cachedPrefs;
    }
    const parsed = JSON.parse(raw) as Partial<SoundPreferences>;
    cachedPrefs = {
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : DEFAULT_PREFS.muted,
      volume:
        typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
          ? Math.max(0, Math.min(1, parsed.volume))
          : DEFAULT_PREFS.volume,
    };
    return cachedPrefs;
  } catch {
    cachedPrefs = DEFAULT_PREFS;
    return cachedPrefs;
  }
}

export function setSoundPreferences(next: Partial<SoundPreferences>): SoundPreferences {
  const merged: SoundPreferences = {
    ...getSoundPreferences(),
    ...next,
  };
  merged.volume = Math.max(0, Math.min(1, merged.volume));
  cachedPrefs = merged;
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(SOUND_PREFS_KEY, JSON.stringify(merged));
    } catch {}
  }
  return merged;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioContext) {
    try {
      sharedAudioContext = new AudioCtx();
    } catch {
      return null;
    }
  }
  if (sharedAudioContext.state === 'suspended') {
    void sharedAudioContext.resume().catch(() => {});
  }
  return sharedAudioContext;
}

function playTone(
  ctx: AudioContext,
  masterGain: number,
  options: {
    freq: number;
    freqEnd?: number;
    type?: OscillatorType;
    delay?: number;
    duration: number;
    gain: number;
  },
) {
  const start = ctx.currentTime + (options.delay ?? 0);
  const stop = start + options.duration;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = options.type ?? 'triangle';
  osc.frequency.setValueAtTime(options.freq, start);
  if (options.freqEnd !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, options.freqEnd), stop);
  }
  const peak = Math.max(0.001, options.gain * masterGain);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(peak, start + Math.min(0.02, options.duration * 0.25));
  amp.gain.exponentialRampToValueAtTime(0.0001, stop);
  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(start);
  osc.stop(stop + 0.01);
}

export function playGameSfx(sfx: GameSfxType): void {
  const prefs = getSoundPreferences();
  if (prefs.muted || prefs.volume <= 0.01) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const v = prefs.volume;
  switch (sfx) {
    case 'tap':
      playTone(ctx, v, { freq: 520, freqEnd: 640, type: 'sine', duration: 0.055, gain: 0.14 });
      break;
    case 'draw':
      playTone(ctx, v, { freq: 340, freqEnd: 580, type: 'triangle', duration: 0.11, gain: 0.2 });
      break;
    case 'summon':
      playTone(ctx, v, { freq: 140, freqEnd: 85, type: 'triangle', duration: 0.16, gain: 0.32 });
      playTone(ctx, v, { freq: 440, freqEnd: 554, type: 'sine', delay: 0.05, duration: 0.16, gain: 0.18 });
      break;
    case 'magic':
      playTone(ctx, v, { freq: 523.25, type: 'sine', duration: 0.12, gain: 0.18 });
      playTone(ctx, v, { freq: 659.25, type: 'sine', delay: 0.06, duration: 0.14, gain: 0.18 });
      playTone(ctx, v, { freq: 783.99, type: 'triangle', delay: 0.12, duration: 0.2, gain: 0.2 });
      break;
    case 'attack':
      playTone(ctx, v, { freq: 320, freqEnd: 110, type: 'sawtooth', duration: 0.16, gain: 0.22 });
      playTone(ctx, v, { freq: 620, freqEnd: 240, type: 'triangle', delay: 0.03, duration: 0.13, gain: 0.2 });
      break;
    case 'damage':
      playTone(ctx, v, { freq: 130, freqEnd: 48, type: 'sawtooth', duration: 0.2, gain: 0.28 });
      playTone(ctx, v, { freq: 210, freqEnd: 75, type: 'square', delay: 0.02, duration: 0.14, gain: 0.12 });
      break;
    case 'life_break':
      playTone(ctx, v, { freq: 180, freqEnd: 60, type: 'sawtooth', duration: 0.26, gain: 0.3 });
      playTone(ctx, v, { freq: 880, freqEnd: 392, type: 'triangle', delay: 0.04, duration: 0.24, gain: 0.22 });
      break;
    case 'turn':
      playTone(ctx, v, { freq: 587.33, type: 'sine', duration: 0.14, gain: 0.18 });
      playTone(ctx, v, { freq: 880, type: 'sine', delay: 0.08, duration: 0.2, gain: 0.2 });
      break;
    case 'reaction':
      playTone(ctx, v, { freq: 740, type: 'triangle', duration: 0.09, gain: 0.22 });
      playTone(ctx, v, { freq: 987.77, type: 'triangle', delay: 0.1, duration: 0.14, gain: 0.24 });
      break;
    case 'emote':
      playTone(ctx, v, { freq: 660, freqEnd: 880, type: 'sine', duration: 0.11, gain: 0.16 });
      break;
    case 'victory':
      playTone(ctx, v, { freq: 523.25, type: 'triangle', duration: 0.16, gain: 0.22 });
      playTone(ctx, v, { freq: 659.25, type: 'triangle', delay: 0.1, duration: 0.16, gain: 0.22 });
      playTone(ctx, v, { freq: 783.99, type: 'triangle', delay: 0.2, duration: 0.18, gain: 0.24 });
      playTone(ctx, v, { freq: 1046.5, type: 'sine', delay: 0.3, duration: 0.36, gain: 0.26 });
      break;
    case 'defeat':
      playTone(ctx, v, { freq: 392, type: 'triangle', duration: 0.2, gain: 0.2 });
      playTone(ctx, v, { freq: 349.23, type: 'triangle', delay: 0.16, duration: 0.2, gain: 0.18 });
      playTone(ctx, v, { freq: 293.66, type: 'sine', delay: 0.32, duration: 0.35, gain: 0.2 });
      break;
  }
}
