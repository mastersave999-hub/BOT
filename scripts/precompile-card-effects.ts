import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Card } from '../src/engine/types';
import { compileCardEffect, cardEffectText } from '../src/engine/ai/effectCompilerCore';
import {
  currentCacheVersionContext,
  serializeEffectCacheArtifact,
  type EffectCacheArtifact,
  type EffectCacheEntry
} from '../src/engine/ai/effectCache';
import {
  DEFAULT_PRECOMPILE_CONCURRENCY,
  DEFAULT_PRECOMPILE_DELAY_MS,
  DEFAULT_PRECOMPILE_LIMIT,
  runPrecompile
} from '../src/engine/ai/precompilePipeline';

/**
 * Phase 9.4 — Controlled Pre-Compile Pipeline (CLI).
 *
 * Compiles a SMALL, explicitly bounded batch of cards that the deterministic
 * adapter cannot yet execute (not VERIFIED_WORKING per classifyCard()) into
 * cached EffectAst candidates. Results are stored in a versioned JSON
 * artifact with COMPILE_CANDIDATE / COMPILED_UNVERIFIED / NEEDS_MANUAL
 * statuses — strictly separate from VERIFIED_WORKING, which only
 * deterministic real-GameState verification (Phase 9.6) can grant.
 *
 * NEVER run this over the whole catalog automatically: the default limit is
 * a small batch and quality must be reviewed between runs (Phase 9 spec §9).
 *
 * Usage:
 *   GEMINI_API_KEY=... npx tsx scripts/precompile-card-effects.ts [flags]
 *
 * Flags:
 *   --dry-run              List target cards and cache hits; no Gemini calls.
 *   --limit <N>            Max cards to compile this run (default 10).
 *   --print-ids <id,id>    Compile only these printIds.
 *   --resume               Continue from the checkpoint file (skip completed).
 *   --checkpoint <path>    Checkpoint file path (default .precompile-checkpoint.json).
 *   --artifact <path>      Artifact JSON path (default precompiled-card-effects.json).
 *   --delay-ms <N>         Delay before each compile start (default 1000).
 *   --timeout-ms <N>       Per-card Gemini request timeout (default 5000).
 *   --concurrency <N>      Parallel compile attempts (default 1).
 */

interface CliArgs {
  dryRun: boolean;
  limit: number;
  printIds: string[] | null;
  resume: boolean;
  checkpointPath: string;
  artifactPath: string;
  delayMs: number;
  concurrency: number;
  timeoutMs: number;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    dryRun: false,
    limit: DEFAULT_PRECOMPILE_LIMIT,
    printIds: null,
    resume: false,
    checkpointPath: '.precompile-checkpoint.json',
    artifactPath: 'precompiled-card-effects.json',
    delayMs: DEFAULT_PRECOMPILE_DELAY_MS,
    concurrency: DEFAULT_PRECOMPILE_CONCURRENCY,
    timeoutMs: 5_000
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      index += 1;
      return next;
    };
    if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--timeout-ms') args.timeoutMs = Number.parseInt(value(), 10);
    else if (flag === '--limit') args.limit = Number.parseInt(value(), 10);
    else if (flag === '--print-ids') args.printIds = value().split(',').map(id => id.trim()).filter(id => id.length > 0);
    else if (flag === '--resume') args.resume = true;
    else if (flag === '--checkpoint') args.checkpointPath = value();
    else if (flag === '--artifact') args.artifactPath = value();
    else if (flag === '--delay-ms') args.delayMs = Number.parseInt(value(), 10);
    else if (flag === '--concurrency') args.concurrency = Number.parseInt(value(), 10);
    else throw new Error(`Unknown flag: ${flag}`);
  }
  if (!Number.isInteger(args.limit) || args.limit < 1) throw new Error('--limit must be a positive integer');
  if (!Number.isInteger(args.delayMs) || args.delayMs < 0) throw new Error('--delay-ms must be a non-negative integer');
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  return args;
}

function readJsonFile(path: string): unknown | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJsonFile(path: string, data: unknown): void {
  const directory = dirname(path);
  if (directory && directory !== '.') mkdirSync(directory, { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const apiKey = process.env.GEMINI_API_KEY;
  const context = currentCacheVersionContext(model);

  if (!args.dryRun && !apiKey) {
    console.error('GEMINI_API_KEY is not set. Set it in the environment, or use --dry-run to inspect targets without calling Gemini.');
    return 1;
  }

  const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

  const checkpoint = args.resume ? (readJsonFile(args.checkpointPath) as Record<string, EffectCacheEntry> | undefined) : undefined;
  const artifact = readJsonFile(args.artifactPath) as EffectCacheArtifact | undefined;
  const artifactEntries = artifact?.format === 'bot-effect-cache' ? artifact.entries : undefined;

  const report = await runPrecompile(
    {
      loadCatalog: () => catalog,
      compile: (card, effectText) => compileCardEffect({
        apiKey: apiKey ?? '',
        model,
        timeoutMs: args.timeoutMs,
        printId: card.printId,
        cardType: card.type,
        subtype: card.subtype ?? null,
        mainEffect: effectText
      })
    },
    {
      limit: args.limit,
      printIds: args.printIds ?? undefined,
      dryRun: args.dryRun,
      delayMs: args.delayMs,
      concurrency: args.concurrency,
      checkpoint: args.resume ? checkpoint : undefined,
      artifactEntries,
      modelId: model,
      onProgress: current => writeJsonFile(args.checkpointPath, current)
    }
  );

  console.log(`[precompile] catalog=${report.catalogSize} verifiedWorkingSkipped=${report.verifiedWorkingSkipped} noTextSkipped=${report.noEffectTextSkipped} duplicatesRemoved=${report.duplicatesRemoved}`);
  if (report.printIdFilteredOut > 0) {
    console.log(`[precompile] printIds not eligible (unknown or VERIFIED_WORKING): ${report.printIdFilteredOut}`);
  }
  console.log(`[precompile] targets=${report.targets.length} cacheHits=${report.cacheHits.length} checkpointResumed=${report.checkpointResumed} dryRun=${report.dryRun}`);
  for (const hit of report.cacheHits) {
    console.log(`[precompile]   cache hit ${hit.printId} -> ${hit.status}`);
  }
  if (report.dryRun) {
    for (const target of report.targets) {
      console.log(`[precompile]   would compile ${target.printId} (${target.effectHash.slice(0, 12)}...)`);
    }
    console.log('[precompile] dry run complete — no Gemini calls were made.');
    return 0;
  }
  console.log(`[precompile] compiled=${report.compiled} compiledUnverified=${report.compiledUnverified} needsManual=${report.needsManual} transientNotCached=${report.transientFailures.length}`);
  for (const failure of report.transientFailures) {
    console.log(`[precompile]   transient (not cached, retry next run): ${failure.printId} (${failure.reason})`);
  }

  // Merge new entries into the existing artifact and persist it.
  const mergedEntries: Record<string, EffectCacheEntry> = { ...(artifactEntries ?? {}), ...report.entries };
  const outputArtifact = serializeEffectCacheArtifact(mergedEntries, context, new Date().toISOString());
  writeJsonFile(args.artifactPath, outputArtifact);
  writeJsonFile(args.checkpointPath, report.checkpoint);
  console.log(`[precompile] artifact written to ${resolve(args.artifactPath)} (${Object.keys(mergedEntries).length} entries)`);
  console.log('[precompile] NOTE: these are COMPILE CANDIDATES only — none of them are VERIFIED_WORKING or AUTO_VERIFIED.');
  return 0;
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error('[precompile] failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
