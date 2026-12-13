import { z } from 'zod';
import { SanitizedAiError } from '../contracts.js';

export const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

export const OpenRouterModelIdSchema = z.string().max(128)
  .regex(/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*:free$/)
  .refine(id => !id.startsWith('openrouter/'));
export const OpenRouterProviderSlugSchema = z.string().max(128)
  .regex(/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*){0,3}$/);

export const OpenRouterProtocolConfigSchema = z.object({
  provider: z.literal('OPENROUTER'),
  modelId: OpenRouterModelIdSchema,
  providerSlug: OpenRouterProviderSlugSchema,
  timeoutMs: z.number().int().min(1).max(90_000),
  maxRequestBytes: z.number().int().min(1).max(256_000),
  maxResponseBytes: z.number().int().min(1).max(256_000),
  maxOutputTokens: z.number().int().min(1).max(32_768),
}).strict();
type OpenRouterProtocolConfig = z.infer<typeof OpenRouterProtocolConfigSchema>;

export function openRouterRequest(config: OpenRouterProtocolConfig,
  messages: readonly { role: string; content: string }[], maxTokens: number): string {
  return JSON.stringify({
    model: config.modelId, messages, max_tokens: maxTokens, stream: false,
    response_format: { type: 'json_object' }, usage: { include: true },
    provider: {
      only: [config.providerSlug], allow_fallbacks: false, require_parameters: true,
      zdr: true, data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 },
    },
  });
}

const tokens = z.number().int().min(0).max(1_000_000_000);
const envelope = z.object({
  model: z.string(),
  error: z.never().optional(),
  choices: z.array(z.object({
    finish_reason: z.enum(['stop', 'length']),
    message: z.object({ content: z.string(), tool_calls: z.tuple([]).optional() }),
  })).length(1),
  usage: z.object({ prompt_tokens: tokens, completion_tokens: tokens, total_tokens: tokens, cost: z.literal(0) }),
});
const invalid = () => new SanitizedAiError('AI_SCHEMA_INVALID', 'Invalid OpenRouter response');

// Terminal accounting must survive an invalid JSON proposal or truncation.
export function openRouterTerminal(raw: unknown, modelId: string) {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success || parsed.data.model !== modelId) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: totalTokens } = parsed.data.usage;
  const choice = parsed.data.choices[0];
  if (!choice || inputTokens + outputTokens !== totalTokens) return undefined;
  return { choice, inputTokens, outputTokens, totalTokens };
}

export function parseOpenRouterProtocolResult<T>(raw: unknown, modelId: string, validate: (raw: unknown) => T) {
  const result = openRouterTerminal(raw, modelId);
  if (!result) throw invalid();
  if (result.choice.finish_reason === 'length') {
    throw new SanitizedAiError('AI_OUTPUT_TRUNCATED', 'OpenRouter output truncated');
  }
  try {
    return {
      value: validate(JSON.parse(result.choice.message.content)), finishReason: 'stop',
      usage: { promptTokens: result.inputTokens, completionTokens: result.outputTokens,
        totalTokens: result.totalTokens, estimated: false },
    };
  } catch { throw invalid(); }
}
