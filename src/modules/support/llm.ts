import { logger } from '../../common/logger';
import { recordLlmOutcome } from '../../common/metrics';
import { config } from '../../config';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmToolDef {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: LlmToolCall[];
      rawParts?: Array<Record<string, unknown>>;
    }
  | { role: 'tool'; name: string; toolCallId: string; content: string };

export type LlmResponse =
  | { type: 'tool_calls'; toolCalls: LlmToolCall[]; rawParts?: Array<Record<string, unknown>> }
  | { type: 'text'; text: string };

export interface LlmProvider {
  readonly name: string;
  chat(messages: LlmMessage[], tools: LlmToolDef[]): Promise<LlmResponse>;
}

export class LlmCallError extends Error {
  constructor(
    public readonly kind: string,
    public readonly detail?: string
  ) {
    super(detail ? `${kind}: ${detail}` : kind);
  }
}

const LLM_TIMEOUT_MS = 8_000;

export function sanitizeProviderDetail(raw: string, apiKey?: string): string {
  let clean = raw.replace(/\s+/g, ' ').trim();
  if (apiKey && apiKey.length > 0) {
    clean = clean.split(apiKey).join('[REDACTED]');
  }
  clean = clean.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  return clean.slice(0, 200);
}

function hasNonEmptyProperties(parameters?: Record<string, unknown>): boolean {
  if (!parameters) return false;
  const props = parameters.properties;
  return Boolean(props && typeof props === 'object' && Object.keys(props).length > 0);
}

export class GeminiProvider implements LlmProvider {
  public readonly name = 'gemini';

  public async chat(messages: LlmMessage[], tools: LlmToolDef[]): Promise<LlmResponse> {
    const apiKey = config.LLM_API_KEY.trim();
    if (!apiKey) {
      recordLlmOutcome('skipped_no_key');
      logger.warn({ reason: 'no_api_key' }, 'Support LLM skipped: no_api_key');
      throw new LlmCallError('no_api_key');
    }

    const systemMsg = messages.find((m) => m.role === 'system');
    const contents: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      } else if (msg.role === 'assistant') {
        if (msg.rawParts && msg.rawParts.length > 0) {
          contents.push({ role: 'model', parts: msg.rawParts });
        } else {
          const parts: Array<Record<string, unknown>> = [];
          if (msg.content) parts.push({ text: msg.content });
          if (msg.toolCalls) {
            for (const tc of msg.toolCalls) {
              parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
            }
          }
          contents.push({ role: 'model', parts });
        }
      } else if (msg.role === 'tool') {
        let parsedResp: Record<string, unknown>;
        try {
          parsedResp = JSON.parse(msg.content) as Record<string, unknown>;
        } catch {
          parsedResp = { result: msg.content };
        }
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: msg.name,
                response: parsedResp,
              },
            },
          ],
        });
      }
    }

    const modelLower = config.LLM_MODEL.toLowerCase();
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: 1024,
    };
    if (modelLower.includes('3.')) {
      // Gemini 3/3.5 uses thinkingLevel (thinkingBudget/temperature are deprecated on 3.5-flash-lite)
      generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
    } else {
      generationConfig.temperature = 0.1;
      // Disable thinking tokens on 2.5 Flash/Lite so tool/text output never starves under token budget
      if (modelLower.includes('2.5') && !modelLower.includes('pro')) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
    }

    const body: Record<string, unknown> = {
      contents,
      tools: [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            // Gemini rejects OBJECT schemas whose `properties` map is empty
            ...(hasNonEmptyProperties(t.parameters) ? { parameters: t.parameters } : {}),
          })),
        },
      ],
      generationConfig,
    };

    if (systemMsg) {
      body.systemInstruction = { parts: [{ text: systemMsg.content }] };
    }

    const model = encodeURIComponent(config.LLM_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      });
    } catch (err) {
      const errName = (err as { name?: string })?.name ?? '';
      const isTimeout = errName === 'TimeoutError' || errName === 'AbortError';
      const kind = isTimeout ? 'timeout' : 'network_error';
      const detail = sanitizeProviderDetail(
        err instanceof Error ? err.message : String(err),
        apiKey
      );
      recordLlmOutcome({ kind, detail });
      logger.warn({ reason: kind, detail, model: config.LLM_MODEL }, 'Support Gemini fetch failed');
      throw new LlmCallError(kind, detail);
    }

    if (!res.ok) {
      const rawErr = await res.text().catch(() => '');
      const detail = sanitizeProviderDetail(rawErr, apiKey);
      const kind = `http_${res.status}`;
      recordLlmOutcome({ kind, detail });
      logger.warn(
        { reason: kind, detail, model: config.LLM_MODEL },
        'Support Gemini HTTP request failed'
      );
      throw new LlmCallError(kind, detail);
    }

    let json: {
      candidates?: Array<{
        content?: {
          parts?: Array<Record<string, unknown>>;
        };
      }>;
    };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      recordLlmOutcome({ kind: 'bad_response_shape', detail: 'Invalid JSON response' });
      logger.warn(
        { reason: 'bad_response_shape', detail: 'Invalid JSON response', model: config.LLM_MODEL },
        'Support Gemini response parse failed'
      );
      throw new LlmCallError('bad_response_shape', 'Invalid JSON response');
    }

    const parts = json?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts) || parts.length === 0) {
      recordLlmOutcome({ kind: 'bad_response_shape', detail: 'Empty candidates parts' });
      logger.warn(
        { reason: 'bad_response_shape', detail: 'Empty candidates parts', model: config.LLM_MODEL },
        'Support Gemini returned bad_response_shape'
      );
      throw new LlmCallError('bad_response_shape', 'Empty candidates parts');
    }

    const toolCalls: LlmToolCall[] = [];
    const textParts: string[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as {
        text?: string;
        functionCall?: { name?: string; args?: Record<string, unknown> };
      };
      if (part.functionCall?.name) {
        toolCalls.push({
          id: `call_${i}_${Date.now()}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
        });
      } else if (typeof part.text === 'string' && part.text.trim()) {
        textParts.push(part.text.trim());
      }
    }

    if (toolCalls.length > 0) {
      recordLlmOutcome('ok');
      return { type: 'tool_calls', toolCalls, rawParts: parts };
    }
    if (textParts.length > 0) {
      recordLlmOutcome('ok');
      return { type: 'text', text: textParts.join('\n') };
    }

    recordLlmOutcome({ kind: 'bad_response_shape', detail: 'No text or functionCall parts' });
    logger.warn(
      {
        reason: 'bad_response_shape',
        detail: 'No text or functionCall parts',
        model: config.LLM_MODEL,
      },
      'Support Gemini returned bad_response_shape'
    );
    throw new LlmCallError('bad_response_shape', 'No text or functionCall parts');
  }
}

export type MockLlmHandler = (
  messages: LlmMessage[],
  tools: LlmToolDef[]
) => Promise<LlmResponse> | LlmResponse;

export class MockLlmProvider implements LlmProvider {
  public readonly name = 'mock';
  private handler: MockLlmHandler;

  constructor(handler: MockLlmHandler) {
    this.handler = handler;
  }

  public async chat(messages: LlmMessage[], tools: LlmToolDef[]): Promise<LlmResponse> {
    return this.handler(messages, tools);
  }
}

let activeProviderOverride: LlmProvider | null = null;

export function setSupportLlmProvider(provider: LlmProvider | null): void {
  activeProviderOverride = provider;
}

export function getSupportLlmProvider(): LlmProvider | null {
  if (activeProviderOverride) return activeProviderOverride;
  if (config.LLM_API_KEY && config.LLM_API_KEY.trim().length > 0) {
    return new GeminiProvider();
  }
  return null;
}
