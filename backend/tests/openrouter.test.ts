import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createChatModel, selectProvider, DEFAULT_OPENROUTER_BASE_URL } from '../src/platform/model.js';

test('OpenRouter is selected when only its key is set, with the default base URL and model', () => {
  assert.equal(selectProvider({ OPENROUTER_API_KEY: 'or-key' }), 'openrouter');
  const model = createChatModel({ OPENROUTER_API_KEY: 'or-key' }) as any;
  assert.equal(model.model, 'openai/gpt-4o-mini');
  assert.equal(model.clientConfig.baseURL, DEFAULT_OPENROUTER_BASE_URL);
  assert.equal(model.clientConfig.apiKey, 'or-key');
});

test('provider order: gateway beats OpenRouter beats OpenAI when keys overlap', () => {
  assert.equal(selectProvider({ OPENROUTER_API_KEY: 'a', OPENAI_API_KEY: 'b' }), 'openrouter');
  assert.equal(selectProvider({ LLM_GATEWAY_API_KEY: 'g', OPENROUTER_API_KEY: 'a' }), 'gateway');
});

test('LLM_PROVIDER forces the chosen provider and rejects unknown names', () => {
  assert.equal(selectProvider({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'b', OPENROUTER_API_KEY: 'a' }), 'openai');
  assert.throws(() => selectProvider({ LLM_PROVIDER: 'anthropic', OPENROUTER_API_KEY: 'a' }), /must be one of/);
  assert.throws(() => createChatModel({ LLM_PROVIDER: 'openrouter' }), /needs OPENROUTER_API_KEY/);
});

test('no provider key gives a clear startup error', () => {
  assert.throws(() => createChatModel({ OPENROUTER_API_KEY: ' ' }), /Set LLM_GATEWAY_API_KEY, OPENROUTER_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY/);
});

test('an OpenRouter chat call hits /chat/completions with Bearer auth and a provider-prefixed model', async () => {
  const seen: { url?: string; auth?: string; body?: any } = {};
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      seen.url = req.url;
      seen.auth = req.headers.authorization;
      seen.body = JSON.parse(raw || '{}');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', created: 0, model: 'openai/gpt-4o-mini',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'pong' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = server.address() as { port: number };
    const model = createChatModel({ OPENROUTER_API_KEY: 'or-test', OPENROUTER_BASE_URL: `http://127.0.0.1:${port}/api/v1/` });
    const reply = await model.invoke('ping');
    assert.equal(reply.content, 'pong');
    assert.equal(seen.url, '/api/v1/chat/completions');
    assert.equal(seen.auth, 'Bearer or-test');
    assert.equal(seen.body.model, 'openai/gpt-4o-mini');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
