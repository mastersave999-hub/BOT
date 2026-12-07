import { getSoundPreferences } from '../engine/audio';

export type JuiceSfxKind =
  | 'cardSnap'
  | 'attackWhoosh'
  | 'combatHit'
  | 'lifeBreak'
  | 'reactionPing'
  | 'powerUp'
  | 'powerDown';

const SFX_COOLDOWN_MS = 35;

let sharedCtx: AudioContext | null = null;
let mutedOverride: boolean | null = null;
const lastPlayedAt = new Map<JuiceSfxKind, number>();

function resolveAudioContextCtor(): (typeof AudioContext) | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

function getOrCreateContext(): AudioContext | null {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return null;
  try {
    if (!sharedCtx || sharedCtx.state === 'closed') {
      sharedCtx = new Ctor();
    }
    if (sharedCtx.state === 'suspended') {
      void sharedCtx.resume().catch(() => {});
    }
    return sharedCtx;
  } catch {
    return null;
  }
}

/** Syncs Combat Juice SFX mute state with the top-bar speaker toggle. */
export function setSfxMuted(muted: boolean): void {
  mutedOverride = muted;
}

/** Reads active mute state, always respecting the existing SoundPreferences store. */
export function isSfxMuted(): boolean {
  if (mutedOverride !== null) return mutedOverride;
  try {
    return getSoundPreferences().muted;
  } catch {
    return false;
  }
}

function resolveVolume(): number {
  try {
    const prefs = getSoundPreferences();
    if (prefs.muted || mutedOverride === true) return 0;
    return Math.max(0, Math.min(1, prefs.volume));
  } catch {
    return mutedOverride === true ? 0 : 0.55;
  }
}

/** Safely unlocks Web Audio on the user's first pointer/keyboard gesture (iOS/Android safe). */
export function unlockSfxAudio(): void {
  const ctx = getOrCreateContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  } catch {
    // Ignore autoplay or restricted environment errors.
  }
}

/** Installs passive one-shot gesture unlock listeners; returns a clean unmount function. */
export function installSfxGestureUnlock(): () => void {
  if (typeof window === 'undefined') return () => {};
  const handleGesture = () => {
    unlockSfxAudio();
    window.removeEventListener('pointerdown', handleGesture);
    window.removeEventListener('keydown', handleGesture);
  };
  window.addEventListener('pointerdown', handleGesture, { passive: true });
  window.addEventListener('keydown', handleGesture, { passive: true });
  return () => {
    window.removeEventListener('pointerdown', handleGesture);
    window.removeEventListener('keydown', handleGesture);
  };
}

function scheduleTone(
  ctx: AudioContext,
  opts: {
    type: OscillatorType;
    freqStart: number;
    freqEnd?: number;
    delay?: number;
    duration: number;
    gain: number;
  }
): void {
  const start = ctx.currentTime + (opts.delay ?? 0);
  const stop = start + opts.duration;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();

  osc.type = opts.type;
  osc.frequency.setValueAtTime(opts.freqStart, start);
  if (opts.freqEnd !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(24, opts.freqEnd), stop);
  }

  const peak = Math.max(0.0005, opts.gain);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(peak, start + Math.min(0.015, opts.duration * 0.25));
  amp.gain.exponentialRampToValueAtTime(0.0001, stop);

  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(start);
  osc.stop(stop + 0.015);
}

function scheduleNoise(
  ctx: AudioContext,
  opts: {
    delay?: number;
    duration: number;
    gain: number;
    filterType: BiquadFilterType;
    freqStart: number;
    freqEnd?: number;
    q?: number;
  }
): void {
  const sampleRate = ctx.sampleRate || 44100;
  const frameCount = Math.max(1, Math.floor(sampleRate * opts.duration));
  const buffer = ctx.createBuffer(1, frameCount, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < frameCount; i += 1) {
    channel[i] = Math.random() * 2 - 1;
  }

  const start = ctx.currentTime + (opts.delay ?? 0);
  const stop = start + opts.duration;
  const src = ctx.createBufferSource();
  src.buffer = buffer;

  const filter = ctx.createBiquadFilter();
  filter.type = opts.filterType;
  filter.frequency.setValueAtTime(opts.freqStart, start);
  if (opts.freqEnd !== undefined) {
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, opts.freqEnd), stop);
  }
  if (opts.q !== undefined) {
    filter.Q.setValueAtTime(opts.q, start);
  }

  const amp = ctx.createGain();
  const peak = Math.max(0.0005, opts.gain);
  amp.gain.setValueAtTime(peak, start);
  amp.gain.exponentialRampToValueAtTime(0.0001, stop);

  src.connect(filter);
  filter.connect(amp);
  amp.connect(ctx.destination);
  src.start(start);
  src.stop(stop + 0.015);
}

/**
 * Plays a lightweight procedural Combat Juice v2 sound effect.
 * Zero external files; strictly respects the Playmat sound/mute toggle.
 */
export function playJuiceSfx(kind: JuiceSfxKind): boolean {
  if (isSfxMuted()) return false;
  const volume = resolveVolume();
  if (volume <= 0.01) return false;

  const now = Date.now();
  const prev = lastPlayedAt.get(kind);
  if (prev !== undefined && now - prev < SFX_COOLDOWN_MS) return false;

  const ctx = getOrCreateContext();
  if (!ctx || ctx.state !== 'running') return false;

  lastPlayedAt.set(kind, now);
  const v = volume * 0.55;

  try {
    switch (kind) {
      case 'cardSnap':
        // Crisp tabletop card snap: airy flick + short tactile click
        scheduleNoise(ctx, {
          duration: 0.048,
          gain: 0.16 * v,
          filterType: 'highpass',
          freqStart: 2400,
          freqEnd: 4600,
        });
        scheduleTone(ctx, {
          type: 'triangle',
          freqStart: 480,
          freqEnd: 210,
          duration: 0.055,
          gain: 0.14 * v,
        });
        break;

      case 'attackWhoosh':
        // Kinetic lunge whoosh: sweeping bandpass rush + sharp blade tail
        scheduleNoise(ctx, {
          duration: 0.14,
          gain: 0.22 * v,
          filterType: 'bandpass',
          freqStart: 620,
          freqEnd: 2600,
          q: 1.4,
        });
        scheduleTone(ctx, {
          type: 'sawtooth',
          freqStart: 420,
          freqEnd: 135,
          delay: 0.015,
          duration: 0.13,
          gain: 0.16 * v,
        });
        break;

      case 'combatHit':
        // Heavy combat hit thud: sub punch + damped crunch
        scheduleTone(ctx, {
          type: 'sine',
          freqStart: 135,
          freqEnd: 42,
          duration: 0.18,
          gain: 0.34 * v,
        });
        scheduleTone(ctx, {
          type: 'triangle',
          freqStart: 220,
          freqEnd: 65,
          duration: 0.11,
          gain: 0.18 * v,
        });
        scheduleNoise(ctx, {
          duration: 0.085,
          gain: 0.18 * v,
          filterType: 'lowpass',
          freqStart: 950,
          freqEnd: 260,
        });
        break;

      case 'lifeBreak':
        // Dramatic LIFE break chime: crimson sub impact + shimmering dual-harmonic bell
        scheduleTone(ctx, {
          type: 'sawtooth',
          freqStart: 165,
          freqEnd: 52,
          duration: 0.24,
          gain: 0.24 * v,
        });
        scheduleTone(ctx, {
          type: 'sine',
          freqStart: 880,
          freqEnd: 659.25,
          delay: 0.02,
          duration: 0.32,
          gain: 0.2 * v,
        });
        scheduleTone(ctx, {
          type: 'triangle',
          freqStart: 1318.5,
          freqEnd: 1046.5,
          delay: 0.055,
          duration: 0.28,
          gain: 0.14 * v,
        });
        scheduleNoise(ctx, {
          delay: 0.015,
          duration: 0.12,
          gain: 0.14 * v,
          filterType: 'highpass',
          freqStart: 2000,
          freqEnd: 4800,
        });
        break;

      case 'reactionPing':
        // Crisp two-tone reaction alert ping
        scheduleTone(ctx, {
          type: 'sine',
          freqStart: 880,
          duration: 0.085,
          gain: 0.18 * v,
        });
        scheduleTone(ctx, {
          type: 'triangle',
          freqStart: 1318.5,
          delay: 0.07,
          duration: 0.14,
          gain: 0.18 * v,
        });
        break;

      case 'powerUp':
        scheduleTone(ctx, {
          type: 'sine',
          freqStart: 587.33,
          freqEnd: 880,
          duration: 0.11,
          gain: 0.11 * v,
        });
        break;

      case 'powerDown':
        scheduleTone(ctx, {
          type: 'triangle',
          freqStart: 392,
          freqEnd: 220,
          duration: 0.12,
          gain: 0.11 * v,
        });
        break;
    }
    return true;
  } catch {
    return false;
  }
}
