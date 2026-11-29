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
  timeoutMs: number;
}

/**
 * Flat result shape (matching the project's existing `GeminiCallResult` style):
 * the project compiles with `strict: false`, where boolean-literal union
 * discriminants do not narrow reliably under TypeScript 7.
 */
export type GeminiTextResult = { ok: boolean; text?: string; reason?: string };

interface GeminiCandidate {
  content?: {
    parts?: Array<{ text?: string }>
  }
}

export function extractGeminiText(data: unknown): string | undefined {
  const candidates = (data as { candidates?: GeminiCandidate[] })?.candidates;
  const text = candidates?.[0]?.content?.parts
    ?.map(part => part.text ?? '')
    .join('')
    .trim();
  return text || undefined;
}

export async function requestGeminiText(request: GeminiTextRequest): Promise<GeminiTextResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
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
          generationConfig: {
            temperature: request.temperature ?? 0.4,
            maxOutputTokens: request.maxOutputTokens ?? 1024,
            responseMimeType: 'application/json',
            ...(request.responseSchema ? { responseSchema: request.responseSchema } : {})
          }
        }),
        signal: controller.signal
      }
    );
    if (response.status === 429) return { ok: false, reason: 'RATE_LIMITED' };
    if (!response.ok) return { ok: false, reason: `GEMINI_HTTP_${response.status}` };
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
