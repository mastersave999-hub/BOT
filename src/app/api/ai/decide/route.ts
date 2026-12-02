import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requestGeminiText } from '../../../../engine/ai/geminiClient'

export const dynamic = 'force-dynamic'

/**
 * Phase 2 of the Hybrid AI Opponent plan: the server-side Gemini "brain".
 *
 * The route receives the redacted `AiDecisionContext` produced by
 * `buildAiContext()` (opponent hidden hand / deck order never included), grounds
 * Gemini in the Battle of Talingchan Official Rulebook v3.2 invariants, and
 * returns a structured decision. Every failure mode (missing key, rate limit,
 * timeout, invalid JSON, illegal actionId) degrades cleanly to a structured
 * fallback signal so the client can run its deterministic heuristic driver.
 */

const MAX_PAYLOAD_CHARS = 256_000
const REQUEST_TIMEOUT_MS = 8000

const cardFlagsSchema = z.object({
  hasJuti: z.boolean(),
  hasOnAttack: z.boolean(),
  hasHumanShield: z.boolean(),
  hasGrit: z.boolean(),
  hasEggKick: z.boolean(),
  hasBackstab: z.boolean(),
  needsTargetAvatar: z.boolean(),
  targetScope: z.string().max(60),
  drawCount: z.number(),
  powerMod: z.number(),
  destroysTarget: z.boolean(),
  bouncesTarget: z.boolean(),
  summonsFromHell: z.boolean(),
  recoversFromHell: z.number()
})

const cardSummarySchema = z.object({
  instanceId: z.string().min(1).max(160),
  name: z.string().max(300),
  type: z.enum(['Avatar', 'Construct', 'Magic', 'Life', 'Token']),
  subtype: z.string().max(80).nullable().optional(),
  cost: z.number(),
  gem: z.number(),
  gemColor: z.string().max(60).nullable().optional(),
  color: z.string().max(60),
  power: z.number(),
  symbol: z.string().max(60).nullable().optional(),
  isRested: z.boolean().optional(),
  netPower: z.number().optional(),
  classification: z.string().max(60),
  mainEffect: z.string().max(2000),
  flags: cardFlagsSchema
})

const lifeDeckSchema = z.object({
  faceUp: z.array(cardSummarySchema).max(40),
  faceDownCount: z.number().int().nonnegative()
})

const actionOptionSchema = z.object({
  actionId: z.string().min(1).max(200),
  kind: z.enum(['SUMMON', 'CAST', 'SET', 'CAST_REACT', 'ACTIVATE_HAND', 'DECLARE_ATTACK', 'DECK_CHOICE', 'HELL_CHOICE', 'DISCARD', 'PASS']),
  cardInstanceId: z.string().max(160).optional(),
  cardName: z.string().max(300).optional(),
  targetHint: z.string().max(300).optional(),
  summary: z.string().max(600)
})

const opponentSummarySchema = z.object({
  playerId: z.string().max(80).optional(),
  name: z.string().max(120),
  isCritical: z.boolean(),
  handCount: z.number().int().nonnegative(),
  avatarZone: z.array(cardSummarySchema).max(12),
  constructZone: z.array(cardSummarySchema).max(12),
  magicZone: z.array(cardSummarySchema).max(12),
  hellFaceUp: z.array(cardSummarySchema).max(40),
  deckCount: z.number().int().nonnegative(),
  lifeDeck: lifeDeckSchema
})

const decisionContextSchema = z.object({
  aiPlayerId: z.string().min(1).max(80),
  activePlayerId: z.string().min(1).max(80),
  turnNumber: z.number().int().nonnegative(),
  roundNumber: z.number().int().nonnegative(),
  phase: z.enum(['DRAW', 'MAIN', 'BATTLE', 'END']),
  mode: z.string().max(40),
  ruleMode: z.string().max(40),
  ai: z.object({
    name: z.string().max(120),
    isCritical: z.boolean(),
    hand: z.array(cardSummarySchema).max(60),
    avatarZone: z.array(cardSummarySchema).max(12),
    constructZone: z.array(cardSummarySchema).max(12),
    magicZone: z.array(cardSummarySchema).max(12),
    hellCount: z.number().int().nonnegative(),
    deckCount: z.number().int().nonnegative(),
    lifeDeck: lifeDeckSchema,
    reactBudget: z.object({
      ownTurnRemaining: z.number(),
      opponentTurnRemaining: z.number()
    })
  }),
  opponent: opponentSummarySchema,
  // Ad-Mua: up to 3 surviving opponents, clockwise from the acting AI.
  opponents: z.array(opponentSummarySchema).max(3).optional(),
  landMagicZone: cardSummarySchema.nullable(),
  pending: z.object({
    deckChoice: z.object({
      kind: z.string().max(40),
      candidates: z.array(cardSummarySchema).max(60),
      minSelect: z.number().int().nonnegative(),
      maxSelect: z.number().int().nonnegative(),
      destination: z.string().max(60)
    }).optional(),
    hellChoice: z.object({
      candidates: z.array(cardSummarySchema).max(60),
      minSelect: z.number().int().nonnegative(),
      maxSelect: z.number().int().nonnegative(),
      destination: z.string().max(60)
    }).optional(),
    endPhaseDiscard: z.object({ requiredDiscards: z.number().int().nonnegative() }).optional(),
    manualOverrideAwaitingApproval: z.boolean().optional()
  }),
  reactionWindow: z.object({
    triggerType: z.string().max(80),
    priorityIsAi: z.boolean(),
    eligibleReactionCardIds: z.array(z.string().max(160)).max(60)
  }).optional(),
  lastGameEvents: z.array(z.string().max(600)).max(20),
  legalActions: z.array(actionOptionSchema).max(80)
})

const decisionSchema = z.object({
  reasoning: z.string().max(240),
  actionId: z.string().min(1).max(200),
  gemPaymentIds: z.array(z.string().min(1).max(160)).max(16).optional(),
  targetIds: z.array(z.string().min(1).max(160)).max(8).optional(),
  choiceIds: z.array(z.string().min(1).max(160)).max(60).optional()
})

/** Structured-output schema enforced on the Gemini response. */
const DECISION_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    reasoning: { type: 'STRING' },
    actionId: { type: 'STRING' },
    gemPaymentIds: { type: 'ARRAY', items: { type: 'STRING' } },
    targetIds: { type: 'ARRAY', items: { type: 'STRING' } },
    choiceIds: { type: 'ARRAY', items: { type: 'STRING' } }
  },
  required: ['reasoning', 'actionId']
} as const

const SYSTEM_PROMPT = `คุณคือผู้เล่น AI ในเกมการ์ด "Battle of Talingchan" (กติกาการ Official Rulebook v3.2)
ตัดสินใจเลือก actionId ที่ดีที่สุดจากรายการ legal actions เท่านั้น โดยยึดกติกา v3.2 ที่สำคัญดังนี้:
- เทิร์นที่ 1 (T1) ของโหมด Duel ห้ามเข้า Battle Phase / ห้ามประกาศโจมตี
- โหมดอัดมั่ว (mode === "AD_MUA", 3-4 คน): รอบที่ 1 ห้ามโจมตีทุกคนจนกว่าผู้เล่นคนสุดท้ายของรอบจะจบเทิร์น (เริ่มโจมตีได้รอบที่ 2), เมื่อผู้เล่นคนใดแพ้ (LIFE หมดหรือเด็คหมด) จะถูกกำจัดทันทีและเกมดำเนินต่อจนเหลือผู้รอดชีวิตคนสุดท้าย — พิจารณาคู่แข่งทุกคนใน opponents[] และเลือกเป้าใน targetIds (ระบุ instanceId ของ Avatar/Construct หรือ "<playerId>:LIFE" เมื่อโจมตี LIFE คู่แข่งคนที่ต้องการ)
- โซน: Avatar Zone สูงสุด 4 ใบปกติ / 6 ใบเมื่อมี Token, Construct Zone ชื่อการ์ดซ้ำกันได้ไม่เกิน 3 ชื่อ, Land Magic Zone 1 ใบเท่านั้น
- จ่าย Cost ด้วย GEM ให้ครบจำนวนและตรงสีพอดี (colorless เช่น "สภาแบงค์" ใช้แทนสีใดก็ได้) และไม่ควรเผาการ์ดทรงพลังเป็น GEM โดยไม่จำเป็น
- การแก้ผลเป็นแบบ All-or-Nothing (Rulebook pp.12-13), ค้นเด็คแล้วต้องสับเด็คทันทีตามกติกา, จบ End Phase มือเกิน 7 ใบต้องทิ้งส่วนเกิน
- คีย์เวิร์ดต่อสู้: ลูกฮึด (รอดตายครั้งแรก), เตะไข่ (โจมตี LIFE ได้), โล่มนุษย์ (บังคับโจมตีผู้มีโล่ก่อน), แทงหลัง (เลือกเป้าหมายอิสระ) และตอบโต้ได้เฉพาะช่วง Reaction Window ที่เปิดอยู่
- การโจมตี Construct: โจมตี Construct ที่หงายหน้าใน Construct Zone ของคู่แข่งได้แม้คู่แข่งจะมี Avatar อยู่, Construct ไม่ช่วยกัน LIFE (ตี LIFE ได้ถ้าไม่มี Avatar), Construct ถูกทำลายเมื่อ POWER ผู้โจมตีมากกว่าเท่านั้น (เท่ากันหรือน้อยกว่า = "ต่อยปูนขำๆ" ไม่ถูกทำลายทั้งคู่)
ประเมินผลแลกเปลี่ยนของการโจมตี/ตอบโต้ อ่านข้อความการ์ดภาษาไทยและไทม์มิ่งที่ให้มา วางแผนหลายขั้นในเทิร์นนี้
ตอบเป็น JSON ตาม schema เท่านั้น: reasoning เป็นภาษาไทยสรุปไม่เกิน 240 ตัวอักษร, actionId ต้องเป็นหนึ่งใน legal action IDs ที่ให้มาเท่านั้น
ห้ามอ้างอิงหรือเปิดเผยการ์ดที่ซ่อนอยู่ของฝ่ายตรงข้าม (มือ/เด็ค/LIFE คว่ำหน้า)`

function fallbackResponse(reason: string, status = 200) {
  return NextResponse.json(
    { fallback: true, reason },
    { status, headers: { 'Cache-Control': 'no-store' } }
  )
}

function buildUserPrompt(context: unknown, legalActionIds: string[]): string {
  return [
    'สถานะเกมปัจจุบัน (redacted AI context):',
    JSON.stringify(context),
    '',
    'legal action IDs ที่เลือกได้เท่านั้น:',
    legalActionIds.map(id => `- ${id}`).join('\n'),
    '',
    'ตอบ JSON เดียวตาม schema: { reasoning, actionId, gemPaymentIds?, targetIds?, choiceIds? }'
  ].join('\n')
}

interface GeminiCallResult {
  ok: boolean;
  decision?: unknown;
  reason?: string;
}

async function callGemini(
  apiKey: string,
  model: string,
  userPrompt: string,
  legalActionIds: string[]
): Promise<GeminiCallResult> {
  const result = await requestGeminiText({
    apiKey,
    model,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    responseSchema: DECISION_RESPONSE_SCHEMA,
    temperature: 0.4,
    maxOutputTokens: 1024,
    timeoutMs: REQUEST_TIMEOUT_MS
  })
  if (!result.ok) return { ok: false, reason: result.reason }
  let raw: unknown
  try {
    raw = JSON.parse(result.text)
  } catch {
    return { ok: false, reason: 'INVALID_JSON' }
  }
  const parsed = decisionSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, reason: 'INVALID_DECISION' }
  // Grounding check: the model may only pick an enumerated legal action.
  if (!legalActionIds.includes(parsed.data.actionId)) {
    return { ok: false, reason: 'ILLEGAL_ACTION_ID' }
  }
  return { ok: true, decision: parsed.data }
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
  const contextResult = decisionContextSchema.safeParse(rawBody)
  if (!contextResult.success) {
    return fallbackResponse('INVALID_CONTEXT', 400)
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return fallbackResponse('MISSING_API_KEY')
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'

  const legalActionIds = contextResult.data.legalActions.map(action => action.actionId)
  const userPrompt = buildUserPrompt(contextResult.data, legalActionIds)

  // One fast retry for transient network errors only (not abort/429/HTTP errors).
  let result = await callGemini(apiKey, model, userPrompt, legalActionIds)
  if (!result.ok && result.reason === 'NETWORK_ERROR') {
    result = await callGemini(apiKey, model, userPrompt, legalActionIds)
  }
  if (!result.ok || !result.decision) return fallbackResponse(result.reason ?? 'UNKNOWN_ERROR')

  return NextResponse.json(
    { fallback: false, decision: result.decision },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
