import { ChatOpenAI } from '@langchain/openai';

export type ModelEnv = Record<string, string | undefined>;
export type Provider = 'gateway' | 'openrouter' | 'openai';

export const DEFAULT_GATEWAY_BASE_URL = 'https://api.llmgateway.io/v1';
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

// Every provider here is OpenAI-compatible, so one ChatOpenAI client serves all of them with a different base URL.
// Selection: LLM_PROVIDER when set; otherwise the first provider whose key is present (gateway, openrouter, openai).
// Keys are never logged.
export function selectProvider(env: ModelEnv = process.env): Provider {
  const explicit = env.LLM_PROVIDER?.trim().toLowerCase();
  if (explicit) {
    if (explicit === 'gateway' || explicit === 'openrouter' || explicit === 'openai') return explicit;
    throw new Error(`LLM_PROVIDER must be one of: gateway, openrouter, openai (got "${explicit}")`);
  }
  if (env.LLM_GATEWAY_API_KEY?.trim()) return 'gateway';
  if (env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  if (env.OPENAI_API_KEY?.trim()) return 'openai';
  throw new Error('Set LLM_GATEWAY_API_KEY, OPENROUTER_API_KEY or OPENAI_API_KEY before starting the agent API');
}

export function createChatModel(env: ModelEnv = process.env) {
  const provider = selectProvider(env);
  const common = { temperature: 0, timeout: 40000, maxRetries: 1 };
  const trimSlash = (url: string) => url.replace(/\/+$/, '');

  if (provider === 'gateway') {
    const apiKey = env.LLM_GATEWAY_API_KEY?.trim();
    if (!apiKey) throw new Error('LLM_PROVIDER=gateway needs LLM_GATEWAY_API_KEY');
    return new ChatOpenAI({
      ...common,
      apiKey,
      model: env.LLM_GATEWAY_MODEL || 'gpt-4o-mini',
      configuration: { baseURL: trimSlash(env.LLM_GATEWAY_BASE_URL || DEFAULT_GATEWAY_BASE_URL) },
    });
  }
  if (provider === 'openrouter') {
    const apiKey = env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) throw new Error('LLM_PROVIDER=openrouter needs OPENROUTER_API_KEY');
    return new ChatOpenAI({
      ...common,
      apiKey,
      // OpenRouter model ids are provider-prefixed, e.g. openai/gpt-4o-mini or anthropic/claude-haiku-4-5.
      model: env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
      configuration: { baseURL: trimSlash(env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL) },
    });
  }
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error('LLM_PROVIDER=openai needs OPENAI_API_KEY');
  return new ChatOpenAI({ ...common, apiKey, model: env.OPENAI_MODEL || 'gpt-4o-mini' });
}
