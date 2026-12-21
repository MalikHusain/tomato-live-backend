import { logger } from '../../common/logger';
import { config } from '../../config';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; name: string; toolCallId: string; content: string };

export type LlmResponse =
  | { type: 'tool_calls'; toolCalls: LlmToolCall[] }
  | { type: 'text'; text: string };

export interface LlmProvider {
  readonly name: string;
  chat(messages: LlmMessage[], tools: LlmToolDef[]): Promise<LlmResponse>;
}

const LLM_TIMEOUT_MS = 8_000;

export class GeminiProvider implements LlmProvider {
  public readonly name = 'gemini';

  public async chat(messages: LlmMessage[], tools: LlmToolDef[]): Promise<LlmResponse> {
    const apiKey = config.LLM_API_KEY;
    if (!apiKey) {
      throw new Error('LLM_API_KEY is not configured');
    }

    const systemMsg = messages.find((m) => m.role === 'system');
    const contents: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      } else if (msg.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) parts.push({ text: msg.content });
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
          }
        }
        contents.push({ role: 'model', parts });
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

    const body: Record<string, unknown> = {
      contents,
      tools: [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 300,
      },
    };

    if (systemMsg) {
      body.systemInstruction = { parts: [{ text: systemMsg.content }] };
    }

    const model = encodeURIComponent(config.LLM_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });

    if (!res.ok) {
      logger.warn({ status: res.status, model: config.LLM_MODEL }, 'Gemini API request failed');
      throw new Error(`Gemini API failed with HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const toolCalls: LlmToolCall[] = [];
    const textParts: string[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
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
      return { type: 'tool_calls', toolCalls };
    }
    if (textParts.length > 0) {
      return { type: 'text', text: textParts.join('\n') };
    }

    throw new Error('Gemini returned empty response');
  }
}

export type MockLlmHandler = (messages: LlmMessage[], tools: LlmToolDef[]) => Promise<LlmResponse> | LlmResponse;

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
