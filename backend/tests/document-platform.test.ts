import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createApp } from '../src/platform/app.js';
import { ConversationStore } from '../src/platform/store.js';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools, writeTools } from '../src/agents/medical/tools.js';
import { medicalPrompt } from '../src/agents/medical/prompt.js';
import { buildAgent } from '../src/platform/graph.js';

// Runs the real document platform API and worker in-process (ai-document-intelligence-platform checkout).
// OCR, LLM extraction and embeddings are synthetic; everything else is the production code path.
test('medical agent against the real document platform: upload, extract, approve, save, index, search and open source',
  { skip: !process.env.DOCUMENT_PLATFORM_PATH }, async () => {
  const root = process.env.DOCUMENT_PLATFORM_PATH!;
  const { createApp: createDocuments } = await import(pathToFileURL(join(root, 'apps/api/src/app.js')).href);
  const { processDocument } = await import(pathToFileURL(join(root, 'apps/worker/src/process.js')).href);
  const records = new PGlite(), agentDb = new PGlite(), uploadDir = await mkdtemp(join(tmpdir(), 'agent-documents-'));
  // Same base table the platform's initDb creates, then its checked-in migrations in order.
  await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const name of (await readdir(join(root, 'apps/api/migrations'))).sort()) if (name.endsWith('.sql')) await records.exec(await readFile(join(root, 'apps/api/migrations', name), 'utf8'));

  const alice = 's'.repeat(40), bob = 'o'.repeat(40);
  const draft = { prescriptionDate: '2026-12-01', doctorName: 'Dr Synthetic', diagnosis: null, notes: null,
    medicines: [{ name: 'Example medicine', dosage: null, frequency: null, duration: null, instructions: null }] };
  const ocrText = 'Doctor: Dr Synthetic\nDate: 2026-12-01\nMedicine: Example medicine for blood pressure';
  const previousLlmUrl = process.env.LLM_URL; process.env.LLM_URL = 'http://test-llm';
  const embed = async (texts: string[]) => texts.map(text => [text.length % 7 + 1, /blood/i.test(text) ? 1 : 0, 1]);
  const documents = createDocuments({
    pool: records, uploadDir, apiTokens: { [alice]: 'alice', [bob]: 'bob' },
    embeddingProvider: { model: 'synthetic-embedding', embed },
    fetchFn: async () => Response.json({ provider: 'synthetic-test', draft: { ...draft, uncertainFields: ['dosage'] } }),
    queue: { add: async (_name: string, job: any) => processDocument(job, { pool: records, ocrUrl: 'http://test-ocr', llmUrl: 'http://test-llm',
      fetchFn: async (url: string) => url.endsWith('/ocr') ? Response.json({ text: ocrText }) : Response.json({ documentType: 'prescription' }) }) },
  });
  const documentServer = documents.listen(0, '127.0.0.1'); await once(documentServer, 'listening');
  const da = documentServer.address(); if (!da || typeof da === 'string') throw new Error('no document server');
  const documentUrl = `http://127.0.0.1:${da.port}/api/v1/`;

  const store = new ConversationStore(agentDb); await store.setup();
  const checkpointer = new MemorySaver(), used: string[] = [];
  const call = (name: string, args: Record<string, unknown>) => { used.push(name); return new AIMessage({ content: '', tool_calls: [{ id: randomUUID(), name, args }] }); };
  // Scripted model: chooses the next tool from the last message, like a real tool-calling model would.
  const model = { invoke: async (messages: BaseMessage[]) => {
    const last = messages.at(-1)!, result = last._getType() === 'tool' ? JSON.parse(String(last.content)) : null;
    if (last._getType() === 'human') {
      const text = String(last.content);
      return text.startsWith('Find') ? call('search_prescriptions', { medicine: 'Example' }) : call('extract_document', { documentId: text.match(/[0-9a-f-]{36}/)![0] });
    }
    if (result?.error) return new AIMessage('Tool failed: ' + result.error);
    switch (last.name) {
      case 'extract_document': return call('create_prescription', result.draft);
      case 'create_prescription': return call('index_document', { documentId: result.document_id });
      case 'index_document': return new AIMessage(`Saved and indexed ${result.chunks} chunk(s) from ${result.documentId}`);
      case 'search_prescriptions': return call('semantic_search', { query: 'blood pressure', mode: 'hybrid', limit: 3 });
      case 'semantic_search': return new AIMessage('Documented: ' + result.results[0].text.split('\n').at(-1));
      default: throw new Error('unexpected tool ' + last.name);
    }
  } };
  const app = createApp({ tokens: { [alice]: 'alice', [bob]: 'bob' }, store, documentApiUrl: documentUrl,
    graphFactory: credential => buildAgent({ model, tools: medicalTools(new DocumentClient(documentUrl, credential)), writes: writeTools, prompt: medicalPrompt, checkpointer }) });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('no server');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path: string, method = 'GET', body?: any, credential = alice) => fetch(base + path, { method,
    headers: { authorization: `Bearer ${credential}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
  try {
    const form = new FormData(); form.append('file', new Blob(['synthetic PNG test payload'], { type: 'image/png' }), 'synthetic.png');
    const uploaded = await request('/chat/documents', 'POST', form); assert.equal(uploaded.status, 202); const doc = await uploaded.json();
    assert.equal((await (await request('/chat/documents/' + doc.id)).json()).status, 'completed');
    assert.equal((await request('/chat/documents/' + doc.id, 'GET', undefined, bob)).status, 404);

    const conversation = await (await request('/chat/conversations', 'POST', { agent: 'medical' })).json();
    const proposal = await (await request('/chat/messages', 'POST', { conversationId: conversation.id, requestId: randomUUID(), text: 'Save document ' + doc.id })).json();
    assert.equal(proposal.status, 'awaiting_approval');
    assert.equal((await records.query('SELECT * FROM prescriptions')).rows.length, 0);
    const pending = proposal.pending[0]; assert.equal(pending.tool, 'create_prescription'); assert.equal(pending.args.medicines[0].dosage, null);

    const approval = { requestId: randomUUID(), callId: pending.callId, interruptId: pending.interruptId, approved: true,
      args: { ...pending.args, medicines: [{ ...pending.args.medicines[0], dosage: '5 mg' }], verificationStatus: 'verified' } };
    assert.equal((await request('/chat/approvals/' + conversation.id, 'POST', approval, bob)).status, 404);
    const saved = await (await request('/chat/approvals/' + conversation.id, 'POST', approval)).json();
    assert.equal(saved.status, 'completed'); assert.match(saved.messages.at(-1).content, /Saved and indexed 1 chunk/);
    const rows = (await records.query<any>('SELECT * FROM prescriptions')).rows;
    assert.equal(rows.length, 1); assert.equal(rows[0].owner_id, 'alice'); assert.equal(rows[0].medicines[0].dosage, '5 mg');
    assert.equal((await records.query('SELECT * FROM document_chunks')).rows.length, 1);
    assert.ok(saved.stats.toolCalls >= 1);

    const found = await (await request('/chat/messages', 'POST', { conversationId: conversation.id, requestId: randomUUID(), text: 'Find Example medicine' })).json();
    assert.match(found.messages.at(-1).content, /Example medicine for blood pressure/);
    assert.ok(found.sources.includes(doc.id));
    assert.deepEqual(used, ['extract_document', 'create_prescription', 'index_document', 'search_prescriptions', 'semantic_search']);

    const source = await request(`/chat/documents/${doc.id}/source`); assert.equal(source.status, 200);
    assert.equal(await source.text(), 'synthetic PNG test payload');
    assert.equal((await request(`/chat/documents/${doc.id}/source`, 'GET', undefined, bob)).status, 404);
  } finally {
    if (previousLlmUrl === undefined) delete process.env.LLM_URL; else process.env.LLM_URL = previousLlmUrl;
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => documentServer.close(() => resolve()));
    await records.close(); await agentDb.close(); await rm(uploadDir, { recursive: true, force: true });
  }
});
