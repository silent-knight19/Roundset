import { describe, expect, it } from 'vitest';
import { OpenRouterProtocolConfigSchema, openRouterRequest, openRouterTerminal,
  parseOpenRouterProtocolResult } from '../src/modules/ai/providers/openRouterProtocol.js';

const modelId = 'example/interviewer:free';
const protocol = {
  provider: 'OPENROUTER', modelId, providerSlug: 'example-provider/us',
  timeoutMs: 1_000, maxRequestBytes: 8_192, maxResponseBytes: 8_192, maxOutputTokens: 256,
};
const response = {
  model: modelId, choices: [{ finish_reason: 'stop', message: { content: '{"fixture":true}' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 },
};

describe('OpenRouter protocol', () => {
  it('requires a pinned free model and sends only a free, single-provider JSON request', () => {
    const cfg = OpenRouterProtocolConfigSchema.parse(protocol);
    const body = JSON.parse(openRouterRequest(cfg, [{ role: 'user', content: 'Synthetic question.' }], 128));
    expect(body).toMatchObject({
      model: modelId, stream: false, max_tokens: 128, response_format: { type: 'json_object' },
      usage: { include: true },
      provider: { only: ['example-provider/us'], allow_fallbacks: false, require_parameters: true,
        zdr: true, data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } },
    });
    expect(body).not.toHaveProperty('models');
    expect(body).not.toHaveProperty('plugins');
    for (const model of ['example/interviewer', 'openrouter/free', 'openrouter/auto:free']) {
      expect(OpenRouterProtocolConfigSchema.safeParse({ ...protocol, modelId: model }).success).toBe(false);
    }
    expect(OpenRouterProtocolConfigSchema.safeParse({ ...protocol, providerSlug: 'https://example.com' }).success).toBe(false);
  });

  it('rejects substituted models, missing usage, positive cost and inconsistent token counts', () => {
    expect(parseOpenRouterProtocolResult(response, modelId, value => value)).toMatchObject({
      value: { fixture: true }, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false },
    });
    for (const invalid of [
      { ...response, model: 'example/other:free' },
      { ...response, usage: undefined },
      { ...response, usage: { ...response.usage, cost: 0.01 } },
      { ...response, usage: { ...response.usage, total_tokens: 14 } },
      { ...response, error: { message: 'Upstream failure' } },
    ]) {
      expect(openRouterTerminal(invalid, modelId)).toBeUndefined();
      expect(() => parseOpenRouterProtocolResult(invalid, modelId, value => value)).toThrow();
    }
  });

  it('accounts for truncated and invalid JSON replies without accepting a proposal', () => {
    const truncated = { ...response, choices: [{ finish_reason: 'length', message: { content: '{' } }] };
    expect(openRouterTerminal(truncated, modelId)?.totalTokens).toBe(15);
    expect(() => parseOpenRouterProtocolResult(truncated, modelId, value => value)).toThrow('truncated');
    const malformed = { ...response, choices: [{ finish_reason: 'stop', message: { content: '{' } }] };
    expect(openRouterTerminal(malformed, modelId)?.totalTokens).toBe(15);
    expect(() => parseOpenRouterProtocolResult(malformed, modelId, value => value)).toThrow();
  });
});
