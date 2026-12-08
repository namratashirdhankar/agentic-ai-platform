import { ChatOpenAI } from '@langchain/openai';

export type ModelEnv = Record<string, string | undefined>;

export const DEFAULT_GATEWAY_BASE_URL = 'https://api.llmgateway.io/v1';

// Picks the chat model. LLM Gateway is OpenAI-compatible, so it reuses ChatOpenAI with a different base URL.
// The gateway is preferred when its key is set; the direct OpenAI key is the fallback. Keys are never logged.
export function createChatModel(env: ModelEnv = process.env) {
  const gatewayKey = env.LLM_GATEWAY_API_KEY?.trim();
  const openAiKey = env.OPENAI_API_KEY?.trim();
  const common = { temperature: 0, timeout: 40000, maxRetries: 1 };

  if (gatewayKey) {
    return new ChatOpenAI({
      ...common,
      apiKey: gatewayKey,
      model: env.LLM_GATEWAY_MODEL || 'gpt-4o-mini',
      configuration: { baseURL: (env.LLM_GATEWAY_BASE_URL || DEFAULT_GATEWAY_BASE_URL).replace(/\/+$/, '') },
    });
  }
  if (openAiKey) {
    return new ChatOpenAI({ ...common, apiKey: openAiKey, model: env.OPENAI_MODEL || 'gpt-4o-mini' });
  }
  throw new Error('Set LLM_GATEWAY_API_KEY (LLM Gateway) or OPENAI_API_KEY before starting the agent API');
}
