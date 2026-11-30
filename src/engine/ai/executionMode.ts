import { AI_EFFECT_AST_SCHEMA_VERSION, RULEBOOK_VERSION } from './effectAst';

/**
 * Phase 9 — centralized execution-mode registry (future-proof requirement).
 *
 * This is an execution-mode architecture OVER the existing engine, not a second
 * resolver. `CardVerificationStatus` in hybridMode.ts ('VERIFIED_WORKING' etc.)
 * describes what the deterministic card-text adapter can execute today; this
 * registry describes how a compiled effect definition is ALLOWED to run and how
 * it migrates MANUAL -> AUTO without touching card data or effect definitions.
 *
 * Rules enforced here:
 * - AI compilation can never grant AUTO_VERIFIED (only deterministic real
 *   GameState verification can).
 * - Demotion AUTO -> MANUAL preserves the compiled definition and metadata.
 * - Verification metadata is invalidated when card text, schema, or rulebook
 *   versions change.
 */

export type ExecutionMode = 'MANUAL' | 'AUTO_CANDIDATE' | 'AUTO_VERIFIED' | 'NEEDS_REVIEW' | 'AUTO_DISABLED';

export interface EffectVerificationMetadata {
  printId: string;
  /** Hash of the normalized effect text the definition was compiled from. */
  effectHash: string;
  rulebookVersion: string;
  astSchemaVersion: string;
  testResult?: 'PASS' | 'FAIL';
  /** ISO timestamp of the last deterministic GameState verification. */
  verifiedAt?: string;
  reason?: string;
}

export interface ExecutionModeRecord extends EffectVerificationMetadata {
  mode: ExecutionMode;
}

/** Deterministic FNV-1a (two seeds) — dependency-free and stable across runtimes. */
export function effectHash(cardText: string): string {
  const normalized = cardText.normalize('NFC').replace(/\s+/g, ' ').trim();
  const hash = (seed: number): string => {
    let value = seed;
    for (let index = 0; index < normalized.length; index += 1) {
      value ^= normalized.charCodeAt(index);
      value = Math.imul(value, 16777619);
    }
    return (value >>> 0).toString(16).padStart(8, '0');
  };
  return `${hash(0x811c9dc5)}${hash(0x01000193)}`;
}

/**
 * The ONLY mode an AI compile result may receive. A fully supported compile is
 * a candidate awaiting deterministic verification — never AUTO_VERIFIED.
 */
export function modeAfterAiCompile(input: { fullySupported: boolean }): ExecutionMode {
  return input.fullySupported ? 'AUTO_CANDIDATE' : 'MANUAL';
}

/** Only a passing deterministic real-GameState test may promote to AUTO_VERIFIED. */
export function modeAfterGameStateVerification(
  metadata: EffectVerificationMetadata,
  passed: boolean
): ExecutionModeRecord {
  return {
    ...metadata,
    mode: passed ? 'AUTO_VERIFIED' : 'NEEDS_REVIEW',
    testResult: passed ? 'PASS' : 'FAIL',
    verifiedAt: new Date().toISOString()
  };
}

/** Rollback AUTO -> MANUAL without losing the compiled definition or metadata. */
export function demoteToManual(record: ExecutionModeRecord, reason: string): ExecutionModeRecord {
  return { ...record, mode: 'MANUAL', reason };
}

/** Manual override may disable an auto path entirely; the definition stays stored. */
export function disableAuto(record: ExecutionModeRecord, reason: string): ExecutionModeRecord {
  return { ...record, mode: 'AUTO_DISABLED', reason };
}

/** Only AUTO_VERIFIED and validated AUTO_CANDIDATE records may execute without the Universal Manual Resolver. */
export function isAutoExecutable(record: ExecutionModeRecord | undefined): boolean {
  return record?.mode === 'AUTO_VERIFIED' || record?.mode === 'AUTO_CANDIDATE';
}

/** Cache/verification invalidation when any versioned input changed. */
export function isVerificationStale(
  record: ExecutionModeRecord,
  current: { effectHash: string; rulebookVersion?: string; astSchemaVersion?: string }
): boolean {
  return record.effectHash !== current.effectHash ||
    (current.rulebookVersion !== undefined && record.rulebookVersion !== current.rulebookVersion) ||
    (current.astSchemaVersion !== undefined && record.astSchemaVersion !== current.astSchemaVersion);
}

export function currentVersionContext(): { rulebookVersion: string; astSchemaVersion: string } {
  return { rulebookVersion: RULEBOOK_VERSION, astSchemaVersion: AI_EFFECT_AST_SCHEMA_VERSION };
}
