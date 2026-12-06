import { NextResponse } from 'next/server'
import { z } from 'zod'
import cardCatalog from '../../../../../cards_clean.json'
import type { Card } from '../../../../engine/types'
import { normalizeCardText } from '../../../../engine/ai/effectAst'
import { modeAfterAiCompile } from '../../../../engine/ai/executionMode'
import { cardEffectText, compileCardEffect } from '../../../../engine/ai/effectCompilerCore'
import { getVerifiedStaticAst } from '../../../../engine/ai/verifiedStaticAsts'

export const dynamic = 'force-dynamic'

/**
 * Phase 9.1 — AI Card Effect Compiler route.
 *
 * Reads a card from the server-side catalog, sends ONLY the interpreter input
 * (printId, card type, printed effect text, versions) to Gemini, and returns a
 * validated Structured Effect AST compile candidate. This route never touches
 * GameState, never sees hidden zones, and never exposes the API key.
 *
 * Every failure mode (missing key, rate limit, timeout, invalid JSON, invalid
 * schema, ungrounded clause, layer mismatch) degrades to a structured fallback
 * with an explicit reason so the caller can route to the Universal Manual
 * Resolver instead of waiting on AI.
 *
 * Phase 9.4: the prompt, response schema, and compile attempt now live in the
 * shared `effectCompilerCore.ts` so the pre-compile CLI compiles with the
 * exact same prompt/schema (and therefore the same cache keys).
 */

export const RESOLVE_CARD_TIMEOUT_MS = 9000

const MAX_PAYLOAD_CHARS = 4_000

const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash-lite'] as const

const MODEL_RETRYABLE_REASONS = new Set([
  'GEMINI_HTTP_404',
  'GEMINI_HTTP_400',
  'GEMINI_HTTP_503',
  'GEMINI_HTTP_500'
])

const ESCALATABLE_QUALITY_REASONS = new Set([
  'INVALID_JSON',
  'INVALID_SCHEMA',
  'EMPTY_CLAUSE'
])

function isComplexCardText(effectText: string): boolean {
  return (
    effectText.length > 150 ||
    effectText.includes('\n') ||
    /เลือกปฏิบัติ|ทอยลูกเต๋า|ทอยเต๋า|หาก|ถ้า/.test(effectText)
  )
}

const bodySchema = z.strictObject({
  printId: z.string().min(1).max(40)
})

const catalog = cardCatalog as unknown as Card[]

function fallbackResponse(reason: string, status = 200, detail?: string) {
  return NextResponse.json(
    { fallback: true, reason, ...(detail ? { detail } : {}) },
    { status, headers: { 'Cache-Control': 'no-store' } }
  )
}

export async function POST(request: Request) {
  let bodyText: string
  try {
    bodyText = await request.text()
  } catch {
    return fallbackResponse('UNREADABLE_BODY', 400)
  }
  if (bodyText.length > MAX_PAYLOAD_CHARS) {
    return fallbackResponse('PAYLOAD_TOO_LARGE', 413)
  }
  let rawBody: unknown
  try {
    rawBody = JSON.parse(bodyText)
  } catch {
    return fallbackResponse('MALFORMED_JSON', 400)
  }
  const bodyResult = bodySchema.safeParse(rawBody)
  if (!bodyResult.success) {
    return fallbackResponse('INVALID_BODY', 400)
  }
  const { printId } = bodyResult.data

  const card = catalog.find(item => item.printId === printId)
  if (!card) return fallbackResponse('CARD_NOT_FOUND', 404)
  const effectText = cardEffectText(card.mainEffect)
  if (!effectText) return fallbackResponse('NO_EFFECT_TEXT')

  // Phase 13.1: Static Verified AST Bundle — zero Gemini quota or API key needed.
  const staticAst = getVerifiedStaticAst(card)
  if (staticAst) {
    return NextResponse.json(
      { fallback: false, compile: { ...staticAst, executionMode: 'AUTO_VERIFIED', model: 'static-verified' } },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return fallbackResponse('MISSING_API_KEY')

  const envModel = process.env.GEMINI_MODEL?.trim()
  const primaryModel = envModel || (isComplexCardText(effectText) ? 'gemini-3.8-flash' : 'gemini-3.5-flash-lite')
  const candidateModels = [...new Set([primaryModel, ...FALLBACK_MODELS])]

  let result = await compileCardEffect({
    apiKey,
    model: candidateModels[0],
    timeoutMs: RESOLVE_CARD_TIMEOUT_MS,
    printId,
    cardType: card.type,
    subtype: card.subtype ?? null,
    mainEffect: effectText
  })
  // One fast retry for transient network errors only (never for 429/timeout).
  if (!result.ok && result.reason === 'NETWORK_ERROR') {
    result = await compileCardEffect({
      apiKey,
      model: candidateModels[0],
      timeoutMs: RESOLVE_CARD_TIMEOUT_MS,
      printId,
      cardType: card.type,
      subtype: card.subtype ?? null,
      mainEffect: effectText
    })
  }
  // If flash-lite struggled with JSON/schema structure, escalate once to gemini-3.8-flash.
  if (
    !result.ok &&
    result.reason &&
    ESCALATABLE_QUALITY_REASONS.has(result.reason) &&
    candidateModels[0] !== 'gemini-3.8-flash'
  ) {
    result = await compileCardEffect({
      apiKey,
      model: 'gemini-3.8-flash',
      timeoutMs: RESOLVE_CARD_TIMEOUT_MS,
      printId,
      cardType: card.type,
      subtype: card.subtype ?? null,
      mainEffect: effectText
    })
  }
  // If the configured model is retired/unavailable (404/400/503/500), try the next healthy model.
  for (let i = 1; i < candidateModels.length && !result.ok && result.reason && MODEL_RETRYABLE_REASONS.has(result.reason); i += 1) {
    result = await compileCardEffect({
      apiKey,
      model: candidateModels[i],
      timeoutMs: RESOLVE_CARD_TIMEOUT_MS,
      printId,
      cardType: card.type,
      subtype: card.subtype ?? null,
      mainEffect: effectText
    })
  }
  if (!result.ok || !result.compiled) return fallbackResponse(result.reason ?? 'UNKNOWN_ERROR', 200, result.detail)

  // AI compilation may only ever produce an AUTO_CANDIDATE execution mode;
  // AUTO_VERIFIED requires deterministic real-GameState verification (Phase 9.6).
  const executionMode = modeAfterAiCompile({ fullySupported: result.fullySupported === true })

  return NextResponse.json(
    { fallback: false, compile: { ...result.compiled, executionMode, model: result.model } },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
