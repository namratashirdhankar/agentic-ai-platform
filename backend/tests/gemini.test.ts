import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { createChatModel, selectProvider } from '../src/platform/model.js';

test('Gemini is selected last in auto mode and can be forced with LLM_PROVIDER', () => {
  assert.equal(selectProvider({ GEMINI_API_KEY: 'g' }), 'gemini');
  assert.equal(selectProvider({ GEMINI_API_KEY: 'g', OPENAI_API_KEY: 'o' }), 'openai');
  assert.equal(selectProvider({ GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'r', LLM_PROVIDER: 'Gemini' }), 'gemini');
  assert.throws(() => createChatModel({ LLM_PROVIDER: 'gemini', OPENAI_API_KEY: 'o' }), /needs GEMINI_API_KEY/);
});

test('Gemini model uses the configured key and model, defaulting to gemini-2.5-flash', () => {
  const model = createChatModel({ GEMINI_API_KEY: ' g-key ' }) as any;
  assert.ok(model instanceof ChatGoogleGenerativeAI);
  assert.equal(model.model, 'gemini-2.5-flash');
  assert.equal(model.apiKey, 'g-key');
  assert.equal((createChatModel({ GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gemini-2.5-pro' }) as any).model, 'gemini-2.5-pro');
  assert.equal(typeof model.bindTools, 'function');
});
