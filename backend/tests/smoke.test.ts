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
import { medicalTools, writeTools, prepareMedicalArgs } from '../src/agents/medical/tools.js';
import { medicalPrompt } from '../src/agents/medical/prompt.js';
import { buildAgent } from '../src/platform/graph.js';

// Runs scripts/smoke.ts (as a separate process, exactly as `scripts/stack.sh smoke` does) against the real document platform API
// and worker plus the agent API, all in-process, with a scripted model. Model provider failures are injected at the UI proxy as the
// agent API reports them (PR #22): 502/503/504 with an "AI model" message. A 500 is a stack bug and must fail the run.
const repo = fileURLToPath(new URL('../..', import.meta.url));
type Failure = 'model-503' | 'model-502' | 'model-504' | 'internal-500';
type Mode = 'scripted' | Failure;
const failures: Record<Failure, [number, string]> = {
  'model-503': [503, 'The AI model provider\'s usage limit for this key is used up. Add credits or try again later.'],
  'model-502': [502, 'The AI model provider rejected the API key or its credit limit. Check the provider key and its limit.'],
  'model-504': [504, 'The AI model did not respond in time'],
  'internal-500': [500, 'internal error'],
};

function smoke(env: Record<string, string>): Promise<{ code: number, output: string }> {
  return new Promise(resolve => execFile(process.execPath, ['--import', 'tsx', join(repo, 'scripts/smoke.ts')],
    { cwd: repo, env: { PATH: process.env.PATH || '', SMOKE_POLL_INTERVAL_MS: '50', SMOKE_DOCUMENT_TIMEOUT_MS: '5000', ...env }, timeout: 60000 },
    (error, stdout, stderr) => {
      if (process.env.SMOKE_TEST_VERBOSE) console.log(stdout + stderr);
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: stdout + stderr });
    }));
}
const row = (output: string, check: string) => output.split('\n').find(line => line.includes(check))?.trim().split(/\s+/)[0];

test('smoke test passes against the in-process stack as the smoke-test owner, cleans up, and only model provider failures are warnings',
  { skip: !process.env.DOCUMENT_PLATFORM_PATH }, async () => {
  const root = process.env.DOCUMENT_PLATFORM_PATH!;
  const { createApp: createDocuments } = await import(pathToFileURL(join(root, 'apps/api/src/app.js')).href);
  const { processDocument } = await import(pathToFileURL(join(root, 'apps/worker/src/process.js')).href);
  const records = new PGlite(), agentDb = new PGlite(), uploadDir = await mkdtemp(join(tmpdir(), 'smoke-documents-'));
  await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const name of (await readdir(join(root, 'apps/api/migrations'))).sort()) if (name.endsWith('.sql')) await records.exec(await readFile(join(root, 'apps/api/migrations', name), 'utf8'));

  // Your token (local-user) and the smoke token (smoke-test), as scripts/stack.sh up maps them in both stacks.
  const userToken = 'u'.repeat(48), token = 'k'.repeat(48), tokens = { [userToken]: 'local-user', [token]: 'smoke-test' };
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
    graphFactory: credential => buildAgent({ model, tools: medicalTools(new DocumentClient(documentApiUrl, credential)), writes: writeTools, prepareArgs: prepareMedicalArgs, prompt: medicalPrompt, checkpointer }) });
  // Stands in for the nginx UI container: serves the app page and forwards /chat to the agent API.
  const ui = express();
  ui.get('/', (_req, res) => { res.type('html').send('<!doctype html><html><body><div id="root"></div></body></html>'); });
  // The agent API's answer to a failure in the model step.
  ui.post(['/chat/messages', '/chat/approvals/:id'], (_req, res, next) => {
    if (mode !== 'scripted') { const [status, error] = failures[mode]; res.status(status).json({ error }); return; }
    next();
  });
  ui.use(agent);
  const agentServer = agent.listen(0, '127.0.0.1'), uiServer = ui.listen(0, '127.0.0.1');
  await Promise.all([once(agentServer, 'listening'), once(uiServer, 'listening')]);
  const port = (server: typeof agentServer) => { const a = server.address(); if (!a || typeof a === 'string') throw new Error('no server'); return a.port; };
  const env = { SMOKE_TOKEN: token, SMOKE_DOCUMENT_URL: documentBase, SMOKE_AGENT_URL: `http://127.0.0.1:${port(agentServer)}`, SMOKE_UI_URL: `http://127.0.0.1:${port(uiServer)}` };
  try {
    // Everything works: every check passes, the record is stored for smoke-test (never local-user) and deleted afterwards.
    const ok = await smoke(env);
    assert.equal(ok.code, 0, ok.output);
    for (const check of ['Document API health', 'Agent API health', 'Agent UI', 'Token accepted', 'Upload via agent proxy', 'Document processing',
      'Create conversation', 'Agent proposes save', 'Approve and save', 'Search question', 'Delete smoke record']) assert.equal(row(ok.output, check), 'PASS', check + '\n' + ok.output);
    assert.match(ok.output, /RESULT: PASS \(all checks passed\)/);
    assert.match(ok.output, /Your saved prescriptions list: Amlodipine/);
    assert.ok(!ok.output.includes(token), 'the token is never printed');
    const saved = (await records.query<any>('SELECT * FROM prescriptions')).rows;
    assert.equal(saved.length, 1); assert.equal(saved[0].owner_id, 'smoke-test'); assert.ok(saved[0].deleted_at, 'the smoke record is deleted');
    const documents = (await records.query<any>('SELECT owner_id FROM documents')).rows;
    assert.ok(documents.length > 0 && documents.every(doc => doc.owner_id === 'smoke-test'), 'the upload belongs to smoke-test');
    const mine = await fetch(`${documentBase}/api/v1/prescriptions`, { headers: { authorization: `Bearer ${userToken}` } }).then(r => r.json());
    assert.deepEqual(mine.records, [], 'local-user sees nothing from smoke runs');

    // Model provider failures (502/503/504 naming "AI model"): infrastructure OK, exit 0. A 500 is a bug: exit 1.
    for (const failure of Object.keys(failures) as Failure[]) {
      mode = failure;
      const result = await smoke(env);
      for (const check of ['Document API health', 'Agent API health', 'Agent UI', 'Token accepted', 'Upload via agent proxy', 'Document processing', 'Create conversation'])
        assert.equal(row(result.output, check), 'PASS', check + '\n' + result.output);
      if (failure === 'internal-500') {
        assert.equal(result.code, 1, result.output);
        assert.equal(row(result.output, 'Agent proposes save'), 'FAIL');
        assert.match(result.output, /HTTP 500: internal error\. This is not a model provider failure/);
        assert.match(result.output, /RESULT: FAIL/);
        continue;
      }
      assert.equal(result.code, 0, result.output);
      assert.equal(row(result.output, 'Agent proposes save'), 'WARN');
      assert.equal(row(result.output, 'Search question'), 'SKIP');
      assert.match(result.output, failure === 'model-503' ? /RESULT: PASS WITH WARNINGS: infrastructure OK, model quota exhausted or rate limited/
        : /RESULT: PASS WITH WARNINGS: infrastructure OK, model provider unavailable/);
    }
    // Strict mode turns a model failure into a failing run.
    mode = 'model-503';
    assert.equal((await smoke({ ...env, SMOKE_STRICT_MODEL: '1' })).code, 1);
    mode = 'scripted';

    // Infrastructure failures exit 1: a token the stacks do not share, and a document API that is down.
    const wrongToken = await smoke({ ...env, SMOKE_TOKEN: 'w'.repeat(48) });
    assert.equal(wrongToken.code, 1, wrongToken.output);
    assert.equal(row(wrongToken.output, 'Token accepted'), 'FAIL'); assert.match(wrongToken.output, /RESULT: FAIL/);
    const documentDown = await smoke({ ...env, SMOKE_DOCUMENT_URL: 'http://127.0.0.1:59999' });
    assert.equal(documentDown.code, 1); assert.equal(row(documentDown.output, 'Document API health'), 'FAIL');
    // `scripts/stack.sh smoke` runs the same check with the smoke token from the stack directory, from any working directory.
    const stackDir = await mkdtemp(join(tmpdir(), 'smoke stack '));
    try {
      await writeFile(join(stackDir, 'token'), userToken + '\n', { mode: 0o600 });
      await writeFile(join(stackDir, 'smoke-token'), token + '\n', { mode: 0o600 });
      const viaStack = await new Promise<{ code: number, output: string }>(resolve => execFile('/bin/bash', [join(repo, 'scripts/stack.sh'), 'smoke'], {
        cwd: stackDir, timeout: 60000, env: { PATH: process.env.PATH || '', STACK_DIR: stackDir, STACK_DOC_URL: env.SMOKE_DOCUMENT_URL, STACK_AGENT_URL: env.SMOKE_AGENT_URL,
          STACK_UI_URL: env.SMOKE_UI_URL, SMOKE_POLL_INTERVAL_MS: '50' } },
        (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: stdout + stderr })));
      assert.equal(viaStack.code, 0, viaStack.output); assert.match(viaStack.output, /RESULT: PASS \(all checks passed\)/);
      assert.ok(!viaStack.output.includes(token));
      assert.equal((await records.query<any>("SELECT count(*)::int AS n FROM prescriptions WHERE owner_id='local-user'")).rows[0].n, 0);
    } finally { await rm(stackDir, { recursive: true, force: true }); }
    // No token at all is a configuration error, and still ends with a RESULT line.
    const noToken = await smoke({ ...env, SMOKE_TOKEN: '' });
    if (!(await readFile(join(repo, '.stack/smoke-token'), 'utf8').catch(() => ''))) {
      assert.equal(noToken.code, 2); assert.match(noToken.output, /RESULT: FAIL \(the smoke test did not run: .*scripts\/stack.sh up/);
    }
  } finally {
    if (previousLlmUrl === undefined) delete process.env.LLM_URL; else process.env.LLM_URL = previousLlmUrl;
    for (const server of [uiServer, agentServer, documentServer]) await new Promise<void>(resolve => server.close(() => resolve()));
    await records.close(); await agentDb.close(); await rm(uploadDir, { recursive: true, force: true });
  }
});
