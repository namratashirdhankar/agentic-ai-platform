import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatModel, DEFAULT_GATEWAY_BASE_URL } from '../src/platform/model.js';

test('LLM Gateway is used when its key is set, with the default base URL', () => {
  const model = createChatModel({ LLM_GATEWAY_API_KEY: 'gw-test-key', OPENAI_API_KEY: '' }) as any;
  assert.equal(model.model, 'gpt-4o-mini');
  assert.equal(model.clientConfig.baseURL, DEFAULT_GATEWAY_BASE_URL);
  assert.equal(model.clientConfig.apiKey, 'gw-test-key');
});

test('gateway model and base URL can be overridden, trailing slashes trimmed', () => {
  const model = createChatModel({
    LLM_GATEWAY_API_KEY: 'k',
    LLM_GATEWAY_MODEL: 'anthropic/claude-haiku-4-5',
    LLM_GATEWAY_BASE_URL: 'https://gateway.example.test/v1///',
  }) as any;
  assert.equal(model.model, 'anthropic/claude-haiku-4-5');
  assert.equal(model.clientConfig.baseURL, 'https://gateway.example.test/v1');
});

test('the gateway wins over a direct OpenAI key when both are set', () => {
  const model = createChatModel({ LLM_GATEWAY_API_KEY: 'gw', OPENAI_API_KEY: 'sk-direct' }) as any;
  assert.equal(model.clientConfig.apiKey, 'gw');
  assert.equal(model.clientConfig.baseURL, DEFAULT_GATEWAY_BASE_URL);
});

test('falls back to the direct OpenAI key when no gateway key is set', () => {
  const model = createChatModel({ OPENAI_API_KEY: 'sk-direct', OPENAI_MODEL: 'gpt-4o' }) as any;
  assert.equal(model.model, 'gpt-4o');
  assert.equal(model.clientConfig.apiKey, 'sk-direct');
  assert.notEqual(model.clientConfig.baseURL, DEFAULT_GATEWAY_BASE_URL);
});

test('fails with a clear message when no model key is configured', () => {
  assert.throws(() => createChatModel({ LLM_GATEWAY_API_KEY: '  ', OPENAI_API_KEY: '' }), /Set LLM_GATEWAY_API_KEY/);
});

test('a chat call goes to the gateway as Bearer-authenticated OpenAI-compatible JSON', async () => {
  const { createServer } = await import('node:http');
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
        id: 'x', object: 'chat.completion', created: 0, model: 'gpt-4o-mini',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'pong' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = server.address() as { port: number };
    const model = createChatModel({
      LLM_GATEWAY_API_KEY: 'gw-test-key',
      LLM_GATEWAY_BASE_URL: `http://127.0.0.1:${port}/v1`,
    });
    const reply = await model.invoke('ping');
    assert.equal(reply.content, 'pong');
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.auth, 'Bearer gw-test-key');
    assert.equal(seen.body.model, 'gpt-4o-mini');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
