'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Flame, Shield, Skull, Swords } from 'lucide-react';
import { subscribeGameEvents, type GameEvent } from '../../engine/gameEvents';

export interface AttackStrikeEvent {
  id: string;
  attackerId: string;
  targetId: string;
  playerId: string;
  targetType: 'AVATAR' | 'CONSTRUCT' | 'LIFE';
  targetPlayerId?: string;
  attackerName?: string;
  targetName?: string;
  attackPower?: number;
  redirectedByShield?: boolean;
  destroyedDefender?: boolean;
  destroyedAttacker?: boolean;
}

export interface StrikeParticle {
  id: string;
  angleDeg: number;
  distance: number;
  size: number;
  delay: number;
  variant: 'primary' | 'spark' | 'ember';
}

export interface AttackVFXProps {
  /**
   * Optional controlled list of active strike events (used by Playmat so both
   * local `resolveDeclaredBattle` calls and multiplayer SYNC frames animate).
   * When omitted, `AttackVFX` subscribes directly to engine `GameEvent`s.
   */
  strikes?: AttackStrikeEvent[];
  /** Invoked after a strike animation finishes its lifecycle. */
  onStrikeComplete?: (id: string) => void;
  /** Duration in milliseconds before an auto-subscribed strike clears itself. */
  durationMs?: number;
}

const DEFAULT_STRIKE_DURATION_MS = 650;

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Deterministic radial particle vectors seeded by strike ID (SSR & test safe). */
export function createStrikeParticles(seed: string, count = 14): StrikeParticle[] {
  const base = hashString(seed);
  const particles: StrikeParticle[] = [];
  for (let i = 0; i < count; i += 1) {
    const h = hashString(`${seed}:${i}:${base}`);
    const jitter = ((h % 19) - 9) * 1.4;
    const angleDeg = (i * (360 / count) + jitter + 360) % 360;
    const distance = 68 + (h % 88);
    const size = 4 + (h % 6);
    const delay = (i % 4) * 0.02;
    const variant: StrikeParticle['variant'] =
      i % 3 === 0 ? 'primary' : i % 3 === 1 ? 'spark' : 'ember';
    particles.push({
      id: `${seed}-p-${i}`,
      angleDeg,
      distance,
      size,
      delay,
      variant,
    });
  }
  return particles;
}

/** Maps a `BATTLE_ENDED` GameEvent (dispatched by `resolveDeclaredBattle`) to an `AttackStrikeEvent`. */
export function strikeFromBattleEndedEvent(event: GameEvent): AttackStrikeEvent | null {
  if (event.type !== 'BATTLE_ENDED') return null;
  const inferredTargetType = event.targetType ?? (event.targetId.endsWith(':LIFE') ? 'LIFE' : 'AVATAR');
  return {
    id: event.eventId,
    attackerId: event.attackerId,
    targetId: event.targetId,
    playerId: event.playerId,
    targetType: inferredTargetType,
    targetPlayerId: event.targetPlayerId,
    attackerName: event.attackerName,
    targetName: event.targetName,
    attackPower: event.attackPower,
    redirectedByShield: event.redirectedByShield,
    destroyedDefender: event.destroyedDefender,
    destroyedAttacker: event.destroyedAttacker,
  };
}

const StrikeBurst: React.FC<{
  strike: AttackStrikeEvent;
  reducedMotion: boolean;
}> = ({ strike, reducedMotion }) => {
  const isLifeStrike = strike.targetType === 'LIFE';
  const particles = createStrikeParticles(strike.id, isLifeStrike ? 18 : 14);
  const accentRingClass = isLifeStrike
    ? 'border-rose-400/90 shadow-[0_0_40px_rgba(244,63,94,0.65)]'
    : strike.redirectedByShield
      ? 'border-sky-400/90 shadow-[0_0_36px_rgba(56,189,248,0.55)]'
      : 'border-amber-400/90 shadow-[0_0_36px_rgba(245,158,11,0.55)]';
  const slashGradient = isLifeStrike
    ? 'from-transparent via-rose-400 to-amber-200'
    : strike.redirectedByShield
      ? 'from-transparent via-sky-300 to-white'
      : 'from-transparent via-amber-300 to-rose-400';

  const StrikeIcon = isLifeStrike
    ? Flame
    : strike.redirectedByShield
      ? Shield
      : strike.destroyedDefender
        ? Skull
        : Swords;

  const badgeTone = isLifeStrike
    ? 'border-rose-400/75 bg-rose-950/90 text-rose-100'
    : strike.redirectedByShield
      ? 'border-sky-400/75 bg-sky-950/90 text-sky-100'
      : 'border-amber-400/75 bg-slate-950/90 text-amber-100';

  const label = isLifeStrike
    ? 'LIFE STRIKE!'
    : strike.redirectedByShield
      ? 'โล่มนุษย์รับการโจมตี!'
      : strike.destroyedDefender
        ? 'ทำลายเป้าหมาย!'
        : 'ปะทะการโจมตี!';

  return (
    <motion.div
      data-testid="attack-vfx-strike"
      data-target-type={strike.targetType}
      className="relative flex items-center justify-center"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.14 } }}
    >
      {/* Screen-edge combat flash */}
      <motion.div
        className={`fixed inset-0 ${
          isLifeStrike ? 'bg-rose-500/15' : 'bg-amber-400/10'
        }`}
        initial={{ opacity: 0 }}
        animate={{ opacity: [0, 0.9, 0] }}
        transition={{ duration: reducedMotion ? 0.18 : 0.34, ease: 'easeOut' }}
      />

      {/* Expanding shockwave ring */}
      {!reducedMotion && (
        <motion.div
          className={`absolute h-28 w-28 rounded-full border-2 ${accentRingClass}`}
          initial={{ scale: 0.3, opacity: 0.95 }}
          animate={{ scale: isLifeStrike ? 2.6 : 2.15, opacity: 0 }}
          transition={{ duration: 0.48, ease: [0.16, 1, 0.3, 1] }}
        />
      )}

      {/* Primary diagonal kinetic slash arc */}
      {!reducedMotion && (
        <>
          <motion.div
            className={`absolute h-1.5 w-56 origin-center rounded-full bg-gradient-to-r ${slashGradient} blur-[0.5px] sm:w-72`}
            style={{ rotate: -26 }}
            initial={{ scaleX: 0.1, x: -90, opacity: 0 }}
            animate={{ scaleX: [0.2, 1.15, 0.9], x: [-70, 12, 42], opacity: [0, 1, 0] }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
          />
          <motion.div
            className={`absolute h-1 w-40 origin-center rounded-full bg-gradient-to-r ${slashGradient} sm:w-52`}
            style={{ rotate: isLifeStrike ? 32 : 18 }}
            initial={{ scaleX: 0.1, x: 75, opacity: 0 }}
            animate={{ scaleX: [0.15, 1.05, 0.85], x: [60, -8, -32], opacity: [0, 0.9, 0] }}
            transition={{ duration: 0.3, delay: 0.05, ease: [0.16, 1, 0.3, 1] }}
          />
        </>
      )}

      {/* Radial spark particles */}
      {!reducedMotion &&
        particles.map((particle) => {
          const rad = (particle.angleDeg * Math.PI) / 180;
          const tx = Math.cos(rad) * particle.distance;
          const ty = Math.sin(rad) * particle.distance;
          const colorClass =
            particle.variant === 'primary'
              ? isLifeStrike
                ? 'bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.9)]'
                : 'bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.9)]'
              : particle.variant === 'spark'
                ? 'bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]'
                : 'bg-orange-400 shadow-[0_0_8px_rgba(251,146,60,0.85)]';

          return (
            <motion.span
              key={particle.id}
              data-testid="attack-vfx-particle"
              className={`absolute rounded-full ${colorClass}`}
              style={{ width: particle.size, height: particle.size }}
              initial={{ x: 0, y: 0, scale: 0.4, opacity: 1 }}
              animate={{ x: tx, y: ty, scale: [0.8, 1.2, 0.1], opacity: [1, 0.95, 0] }}
              transition={{
                duration: 0.44,
                delay: particle.delay,
                ease: [0.16, 1, 0.3, 1],
              }}
            />
          );
        })}

      {/* Impact emblem & summary callout */}
      <motion.div
        className={`relative flex items-center gap-2.5 rounded-xl border px-4 py-2 backdrop-blur-sm ${badgeTone}`}
        initial={{ scale: reducedMotion ? 0.96 : 0.72, opacity: 0, y: 8 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={{ scale: 0.94, opacity: 0, y: -6 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
      >
        <StrikeIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 text-left">
          <p className="text-xs font-bold tracking-wide sm:text-sm whitespace-nowrap">
            {label}
            {typeof strike.attackPower === 'number' ? ` · PWR ${strike.attackPower}` : ''}
          </p>
          {(strike.attackerName || strike.targetName) && (
            <p className="truncate max-w-[16rem] text-[11px] opacity-90">
              {strike.attackerName ?? 'Avatar'} → {strike.targetName ?? strike.targetType}
            </p>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
};

export const AttackVFX: React.FC<AttackVFXProps> = ({
  strikes,
  onStrikeComplete,
  durationMs = DEFAULT_STRIKE_DURATION_MS,
}) => {
  const prefersReducedMotion = useReducedMotion() ?? false;
  const [internalStrikes, setInternalStrikes] = useState<AttackStrikeEvent[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seenIdsRef = useRef<Set<string>>(new Set());

  const isControlled = strikes !== undefined;

  useEffect(() => {
    if (isControlled) return;
    const unsubscribe = subscribeGameEvents((event) => {
      const strike = strikeFromBattleEndedEvent(event);
      if (!strike || seenIdsRef.current.has(strike.id)) return;
      seenIdsRef.current.add(strike.id);
      if (seenIdsRef.current.size > 128) {
        const oldest = seenIdsRef.current.values().next().value;
        if (oldest !== undefined) seenIdsRef.current.delete(oldest);
      }
      setInternalStrikes((prev) => [...prev.slice(-2), strike]);
      const timer = setTimeout(() => {
        setInternalStrikes((prev) => prev.filter((item) => item.id !== strike.id));
        timersRef.current.delete(strike.id);
        onStrikeComplete?.(strike.id);
      }, durationMs);
      timersRef.current.set(strike.id, timer);
    });

    return () => {
      unsubscribe();
      timersRef.current.forEach(clearTimeout);
      timersRef.current.clear();
    };
  }, [durationMs, isControlled, onStrikeComplete]);

  const activeStrikes = (isControlled ? strikes : internalStrikes).slice(-2);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[58] flex items-center justify-center overflow-hidden"
    >
      <AnimatePresence mode="popLayout">
        {activeStrikes.map((strike) => (
          <StrikeBurst
            key={strike.id}
            strike={strike}
            reducedMotion={prefersReducedMotion}
          />
        ))}
      </AnimatePresence>
    </div>
  );
};
