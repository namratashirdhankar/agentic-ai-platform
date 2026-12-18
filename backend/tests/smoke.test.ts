import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { execFile } from 'node:child_process';
import { readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createApp } from '../src/platform/app.js';
import { ConversationStore } from '../src/platform/store.js';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools, writeTools } from '../src/agents/medical/tools.js';
import { medicalPrompt } from '../src/agents/medical/prompt.js';
import { buildAgent } from '../src/platform/graph.js';

// Runs scripts/smoke.ts (as a separate process, exactly as `scripts/stack.sh smoke` does) against the real document platform API
// and worker plus the agent API, all in-process. The model is scripted, or fails like OpenRouter does when its free daily quota is used up.
const repo = fileURLToPath(new URL('../..', import.meta.url));
type Mode = 'scripted' | 'quota' | 'mapped-503';

function smoke(env: Record<string, string>): Promise<{ code: number, output: string }> {
  return new Promise(resolve => execFile(process.execPath, ['--import', 'tsx', join(repo, 'scripts/smoke.ts')],
    { cwd: repo, env: { PATH: process.env.PATH || '', SMOKE_POLL_INTERVAL_MS: '50', SMOKE_DOCUMENT_TIMEOUT_MS: '5000', ...env }, timeout: 60000 },
    (error, stdout, stderr) => {
      if (process.env.SMOKE_TEST_VERBOSE) console.log(stdout + stderr);
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: stdout + stderr });
    }));
}
const row = (output: string, check: string) => output.split('\n').find(line => line.includes(check))?.trim().split(/\s+/)[0];

test('smoke test passes against the in-process stack and reports model quota failures as warnings',
  { skip: !process.env.DOCUMENT_PLATFORM_PATH }, async () => {
  const root = process.env.DOCUMENT_PLATFORM_PATH!;
  const { createApp: createDocuments } = await import(pathToFileURL(join(root, 'apps/api/src/app.js')).href);
  const { processDocument } = await import(pathToFileURL(join(root, 'apps/worker/src/process.js')).href);
  const records = new PGlite(), agentDb = new PGlite(), uploadDir = await mkdtemp(join(tmpdir(), 'smoke-documents-'));
  await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const name of (await readdir(join(root, 'apps/api/migrations'))).sort()) if (name.endsWith('.sql')) await records.exec(await readFile(join(root, 'apps/api/migrations', name), 'utf8'));

  const token = 'k'.repeat(48), tokens = { [token]: 'local-user' };
  const ocrText = 'SYNTHETIC TEST PRESCRIPTION\nDoctor: Dr Synthetic Example\nDate: 2026-12-01\nAmlodipine 5 mg tablet once daily for 30 days';
  const draft = { prescriptionDate: '2026-12-01', doctorName: 'Dr Synthetic Example', diagnosis: null, notes: null,
    medicines: [{ name: 'Amlodipine', dosage: '5 mg', frequency: 'once daily', duration: '30 days', instructions: null }] };
  const previousLlmUrl = process.env.LLM_URL; process.env.LLM_URL = 'http://test-llm';
  const documents = createDocuments({
    pool: records, uploadDir, apiTokens: tokens,
    embeddingProvider: { model: 'synthetic-embedding', embed: async (texts: string[]) => texts.map(text => [text.length % 7 + 1, 1, 1]) },
    fetchFn: async () => Response.json({ provider: 'synthetic-test', draft }),
    queue: { add: async (_name: string, job: any) => processDocument(job, { pool: records, ocrUrl: 'http://test-ocr', llmUrl: 'http://test-llm',
      fetchFn: async (url: string) => url.endsWith('/ocr') ? Response.json({ text: ocrText }) : Response.json({ documentType: 'prescription' }) }) },
  });
  const documentServer = documents.listen(0, '127.0.0.1'); await once(documentServer, 'listening');
  const da = documentServer.address(); if (!da || typeof da === 'string') throw new Error('no document server');
  const documentBase = `http://127.0.0.1:${da.port}`;

  let mode: Mode = 'scripted';
  const store = new ConversationStore(agentDb); await store.setup();
  const checkpointer = new MemorySaver();
  const call = (name: string, args: Record<string, unknown>) => new AIMessage({ content: '', tool_calls: [{ id: randomUUID(), name, args }] });
  const model = { invoke: async (messages: BaseMessage[]) => {
    // OpenRouter's error once the free-models-per-day quota is used up, as the OpenAI client raises it.
    if (mode !== 'scripted') throw Object.assign(new Error('Rate limit exceeded: free-models-per-day'), { status: 429, lc_error_code: 'MODEL_RATE_LIMIT' });
    const last = messages.at(-1)!, result = last._getType() === 'tool' ? JSON.parse(String(last.content)) : null;
    if (last._getType() === 'human') {
      const text = String(last.content), documentId = text.match(/[0-9a-f-]{36}/)?.[0];
      return documentId ? call('extract_document', { documentId }) : call('search_prescriptions', {});
    }
    if (result?.error) return new AIMessage('Tool failed: ' + result.error);
    switch (last.name) {
      case 'extract_document': return call('create_prescription', { documentId: result.documentId ?? result.document_id, ...result.draft });
      case 'create_prescription': return call('index_document', { documentId: result.document_id });
      case 'index_document': return new AIMessage(`Saved and indexed ${result.chunks} chunk(s).`);
      case 'search_prescriptions': return new AIMessage('Your saved prescriptions list: ' + result.records.flatMap((r: any) => r.medicines.map((m: any) => m.name)).join(', '));
      default: throw new Error('unexpected tool ' + last.name);
    }
  } };
  const documentApiUrl = `${documentBase}/api/v1/`;
  const agent = createApp({ tokens, store, documentApiUrl,
    graphFactory: credential => buildAgent({ model, tools: medicalTools(new DocumentClient(documentApiUrl, credential)), writes: writeTools, prompt: medicalPrompt, checkpointer }) });
  // Stands in for the nginx UI container: serves the app page and forwards /chat to the agent API.
  const ui = express();
  ui.get('/', (_req, res) => { res.type('html').send('<!doctype html><html><body><div id="root"></div></body></html>'); });
  // An API build with the model-error mapping (PR #22) answers a quota failure with this 503 instead of a 500.
  ui.post(['/chat/messages', '/chat/approvals/:id'], (_req, res, next) => {
    if (mode === 'mapped-503') { res.status(503).json({ error: 'The AI model provider\'s usage limit for this key is used up. Add credits or try again later.' }); return; }
    next();
  });
  ui.use(agent);
  const agentServer = agent.listen(0, '127.0.0.1'), uiServer = ui.listen(0, '127.0.0.1');
  await Promise.all([once(agentServer, 'listening'), once(uiServer, 'listening')]);
  const port = (server: typeof agentServer) => { const a = server.address(); if (!a || typeof a === 'string') throw new Error('no server'); return a.port; };
  const env = { SMOKE_TOKEN: token, SMOKE_DOCUMENT_URL: documentBase, SMOKE_AGENT_URL: `http://127.0.0.1:${port(agentServer)}`, SMOKE_UI_URL: `http://127.0.0.1:${port(uiServer)}` };
  try {
    // Everything works: every check passes and a record for the uploaded document is stored.
    const ok = await smoke(env);
    assert.equal(ok.code, 0, ok.output);
    for (const check of ['Document API health', 'Agent API health', 'Agent UI', 'Token accepted', 'Upload via agent proxy', 'Document processing',
      'Create conversation', 'Agent proposes save', 'Approve and save', 'Search question']) assert.equal(row(ok.output, check), 'PASS', check + '\n' + ok.output);
    assert.match(ok.output, /RESULT: PASS \(all checks passed\)/);
    assert.match(ok.output, /Your saved prescriptions list: Amlodipine/);
    assert.ok(!ok.output.includes(token), 'the token is never printed');
    const saved = (await records.query<any>('SELECT * FROM prescriptions')).rows;
    assert.equal(saved.length, 1); assert.equal(saved[0].owner_id, 'local-user');

    // Model quota used up. Without the model-error mapping the API answers 500, with it 503; both are infrastructure OK, exit 0.
    for (const failure of ['quota', 'mapped-503'] as const) {
      mode = failure;
      const quota = await smoke(env);
      assert.equal(quota.code, 0, quota.output);
      for (const check of ['Document API health', 'Agent API health', 'Agent UI', 'Token accepted', 'Upload via agent proxy', 'Document processing', 'Create conversation'])
        assert.equal(row(quota.output, check), 'PASS', check + '\n' + quota.output);
      assert.equal(row(quota.output, 'Agent proposes save'), 'WARN');
      assert.equal(row(quota.output, 'Search question'), 'SKIP');
      assert.match(quota.output, /RESULT: PASS WITH WARNINGS: infrastructure OK, model/);
      if (failure === 'mapped-503') assert.match(quota.output, /infrastructure OK, model quota exhausted or rate limited/);
      // Strict mode turns the same model failure into a failing run.
      if (failure === 'mapped-503') assert.equal((await smoke({ ...env, SMOKE_STRICT_MODEL: '1' })).code, 1);
    }
    mode = 'scripted';

    // Infrastructure failures exit 1: a token the stacks do not share, and a document API that is down.
    const wrongToken = await smoke({ ...env, SMOKE_TOKEN: 'w'.repeat(48) });
    assert.equal(wrongToken.code, 1, wrongToken.output);
    assert.equal(row(wrongToken.output, 'Token accepted'), 'FAIL'); assert.match(wrongToken.output, /RESULT: FAIL/);
    const documentDown = await smoke({ ...env, SMOKE_DOCUMENT_URL: 'http://127.0.0.1:59999' });
    assert.equal(documentDown.code, 1); assert.equal(row(documentDown.output, 'Document API health'), 'FAIL');
    // `scripts/stack.sh smoke` runs the same check with the token from the stack directory.
    const stackDir = await mkdtemp(join(tmpdir(), 'smoke-stack-'));
    try {
      await writeFile(join(stackDir, 'token'), token + '\n', { mode: 0o600 });
      const viaStack = await new Promise<{ code: number, output: string }>(resolve => execFile('/bin/bash', [join(repo, 'scripts/stack.sh'), 'smoke'], {
        cwd: repo, timeout: 60000, env: { PATH: process.env.PATH || '', STACK_DIR: stackDir, STACK_DOC_URL: env.SMOKE_DOCUMENT_URL, STACK_AGENT_URL: env.SMOKE_AGENT_URL,
          STACK_UI_URL: env.SMOKE_UI_URL, SMOKE_POLL_INTERVAL_MS: '50' } },
        (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: stdout + stderr })));
      assert.equal(viaStack.code, 0, viaStack.output); assert.match(viaStack.output, /RESULT: PASS \(all checks passed\)/);
      assert.ok(!viaStack.output.includes(token));
    } finally { await rm(stackDir, { recursive: true, force: true }); }
    // No token at all is a configuration error.
    const noToken = await smoke({ ...env, SMOKE_TOKEN: '' });
    if (!(await readFile(join(repo, '.stack/token'), 'utf8').catch(() => ''))) { assert.equal(noToken.code, 2); assert.match(noToken.output, /scripts\/stack.sh up/); }
  } finally {
    if (previousLlmUrl === undefined) delete process.env.LLM_URL; else process.env.LLM_URL = previousLlmUrl;
    for (const server of [uiServer, agentServer, documentServer]) await new Promise<void>(resolve => server.close(() => resolve()));
    await records.close(); await agentDb.close(); await rm(uploadDir, { recursive: true, force: true });
  }
});
