/**
 * Shared server-side Gemini client (Phase 9.1).
 *
 * Extracted from the inline fetch logic in `/api/ai/decide` so both the AI
 * decision route and the new card-effect compiler route share one transport
 * with consistent timeout, error-reason, and text-extraction behavior.
 * Server-only: reads the API key from the environment at the call site and
 * never logs or returns it.
 */

export interface GeminiTextRequest {
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** Gemini structured-output response schema (OpenAPI subset). */
  responseSchema?: object;
  temperature?: number;
  maxOutputTokens?: number;
  /** Optional thinking depth for Gemini 3+/4+ models (ignored for legacy 2.5 models). */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  timeoutMs: number;
}

/**
 * Flat result shape (matching the project's existing `GeminiCallResult` style):
 * the project compiles with `strict: false`, where boolean-literal union
 * discriminants do not narrow reliably under TypeScript 7.
 */
export type GeminiTextResult = { ok: boolean; text?: string; reason?: string; detail?: string };

interface GeminiCandidate {
  content?: {
    parts?: Array<{ text?: string; thought?: boolean }>
  }
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

export function extractGeminiText(data: unknown): string | undefined {
  const candidates = (data as { candidates?: GeminiCandidate[] })?.candidates;
  const parts = candidates?.[0]?.content?.parts ?? [];
  // Gemini 3+/4+ reasoning models may include thought parts (`thought: true`).
  // Never concatenate thought text with the JSON output or JSON.parse fails.
  const nonThought = parts.filter(part => part.thought !== true);
  const effectiveParts = nonThought.length > 0 ? nonThought : parts;
  const text = effectiveParts
    .map(part => part.text ?? '')
    .join('')
    .trim();
  if (!text) return undefined;
  return stripJsonCodeFences(text) || undefined;
}

function supportsThinkingLevel(model: string): boolean {
  return /^gemini-[34]/i.test(model.trim());
}

async function extractHttpErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const raw = await response.text();
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string; status?: string } };
      const msg = parsed?.error?.message?.trim();
      if (msg) return msg.slice(0, 180);
    } catch {
      // Plain text error body
    }
    return raw.trim().slice(0, 180) || undefined;
  } catch {
    return undefined;
  }
}

export async function requestGeminiText(request: GeminiTextRequest): Promise<GeminiTextResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const generationConfig: Record<string, unknown> = {
      temperature: request.temperature ?? 0.4,
      maxOutputTokens: request.maxOutputTokens ?? 1024,
      responseMimeType: 'application/json',
      ...(request.responseSchema ? { responseSchema: request.responseSchema } : {})
    };
    if (request.thinkingLevel && supportsThinkingLevel(request.model)) {
      generationConfig.thinkingConfig = {
        thinkingLevel: request.thinkingLevel,
        includeThoughts: false
      };
    }

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': request.apiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: request.systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
          generationConfig
        }),
        signal: controller.signal
      }
    );
    if (response.status === 429) return { ok: false, reason: 'RATE_LIMITED' };
    if (!response.ok) {
      const detail = await extractHttpErrorDetail(response);
      return { ok: false, reason: `GEMINI_HTTP_${response.status}`, ...(detail ? { detail } : {}) };
    }
    const data: unknown = await response.json();
    const text = extractGeminiText(data);
    if (!text) return { ok: false, reason: 'EMPTY_RESPONSE' };
    return { ok: true, text };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return { ok: false, reason: 'TIMEOUT' };
    return { ok: false, reason: 'NETWORK_ERROR' };
  } finally {
    clearTimeout(timer);
  }
}
