import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createApp } from '../../src/platform/app.js';
import { ConversationStore } from '../../src/platform/store.js';
import { DocumentClient } from '../../src/platform/client.js';
import { medicalTools, writeTools, prepareMedicalArgs } from '../../src/agents/medical/tools.js';
import { medicalPrompt } from '../../src/agents/medical/prompt.js';
import { buildAgent, type Model } from '../../src/platform/graph.js';

// Runs the real document platform API and worker in-process (ai-document-intelligence-platform checkout at
// DOCUMENT_PLATFORM_PATH) next to the medical agent app. OCR, LLM extraction and embeddings are synthetic;
// everything else, including the platform's migrations, repository and routes, is the production code path.
export const platformPath = process.env.DOCUMENT_PLATFORM_PATH;
export const alice = 's'.repeat(40), bob = 'o'.repeat(40);
export const syntheticDraft = { prescriptionDate: '2026-12-01', doctorName: 'Dr Synthetic', diagnosis: null, notes: null,
  medicines: [{ name: 'Example medicine', dosage: null, frequency: null, duration: null, instructions: null }] };
export const syntheticOcr = 'Doctor: Dr Synthetic\nDate: 2026-12-01\nMedicine: Example medicine for blood pressure';

export type ToolResult = { name: string, content: string, result: any };
export type Turn = {
  messages: BaseMessage[], last: BaseMessage,
  // The user's latest message and, when the model is called after a tool, that tool's name and parsed result.
  text: string, tool?: string, result: any,
  call: (name: string, args: Record<string, unknown>) => AIMessage, say: (text: string) => AIMessage,
};
const parse = (content: string) => { try { return JSON.parse(content); } catch { return { unparseable: content }; } };

// A tool-calling model driven by a script that, like a real model, decides the next step only from the conversation
// it is given. Every tool name it picks and every tool result it receives are recorded for assertions.
export function scriptedModel(script: (turn: Turn) => AIMessage) {
  const used: string[] = [], received: ToolResult[] = [], answers: string[] = [];
  const model: Model = { invoke: async (messages: BaseMessage[]) => {
    const last = messages.at(-1)!, tool = last._getType() === 'tool' ? (last as any).name as string : undefined;
    if (tool) received.push({ name: tool, content: String(last.content), result: parse(String(last.content)) });
    const human = [...messages].reverse().find(m => m._getType() === 'human');
    const call = (name: string, args: Record<string, unknown>) => { used.push(name); return new AIMessage({ content: '', tool_calls: [{ id: randomUUID(), name, args }] }); };
    const say = (text: string) => { answers.push(text); return new AIMessage(text); };
    return script({ messages, last, text: String(human?.content ?? ''), tool, result: tool ? parse(String(last.content)) : null, call, say });
  } };
  return { model, used, received, answers };
}

type Request = (path: string, method?: string, body?: unknown, credential?: string) => Promise<Response>;
export type Stack = {
  records: PGlite, base: string, documentUrl: string,
  // Agent app (/chat/...) and document platform API (/api/v1/...), each with a user's bearer token.
  request: Request, documentApi: Request,
  upload: (credential?: string) => Promise<string>,
  seed: (fields: { medicines: Record<string, unknown>[], prescriptionDate?: string | null, doctorName?: string | null }, credential?: string) => Promise<any>,
  conversation: (credential?: string) => Promise<string>,
  send: (conversationId: string, text: string, credential?: string) => Promise<any>,
  approve: (conversationId: string, pending: any, decision?: { approved?: boolean, args?: Record<string, unknown> }, credential?: string) => Promise<Response>,
  row: (id: string) => Promise<any>,
  audit: (id: string) => Promise<{ action: string, version: number, owner_id: string }[]>,
  close: () => Promise<void>,
};
const json = (body: unknown): Record<string, string> => body instanceof FormData ? {} : { 'content-type': 'application/json' };
const listen = async (server: Server) => {
  await once(server, 'listening'); const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not start'); return address.port;
};

export async function startStack(model: Model): Promise<Stack> {
  const root = platformPath!;
  const { createApp: createDocuments } = await import(pathToFileURL(join(root, 'apps/api/src/app.js')).href);
  const { processDocument } = await import(pathToFileURL(join(root, 'apps/worker/src/process.js')).href);
  const records = new PGlite(), agentDb = new PGlite(), uploadDir = await mkdtemp(join(tmpdir(), 'agent-documents-'));
  // Same base table the platform's initDb creates, then its checked-in migrations in order.
  await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const name of (await readdir(join(root, 'apps/api/migrations'))).sort()) if (name.endsWith('.sql')) await records.exec(await readFile(join(root, 'apps/api/migrations', name), 'utf8'));

  const embed = async (texts: string[]) => texts.map(text => [text.length % 7 + 1, /blood/i.test(text) ? 1 : 0, 1]);
  const documents = createDocuments({
    pool: records, uploadDir, apiTokens: { [alice]: 'alice', [bob]: 'bob' }, llmUrl: 'http://test-llm',
    embeddingProvider: { model: 'synthetic-embedding', embed },
    fetchFn: async () => Response.json({ provider: 'synthetic-test', draft: { ...syntheticDraft, uncertainFields: ['dosage'] } }),
    queue: { add: async (_name: string, job: any) => processDocument(job, { pool: records, ocrUrl: 'http://test-ocr', llmUrl: 'http://test-llm',
      fetchFn: async (url: string) => url.endsWith('/ocr') ? Response.json({ text: syntheticOcr }) : Response.json({ documentType: 'prescription' }) }) },
  });
  const documentServer: Server = documents.listen(0, '127.0.0.1');
  const documentOrigin = `http://127.0.0.1:${await listen(documentServer)}`, documentUrl = documentOrigin + '/api/v1/';

  const store = new ConversationStore(agentDb); await store.setup();
  const checkpointer = new MemorySaver();
  const app = createApp({ tokens: { [alice]: 'alice', [bob]: 'bob' }, store, documentApiUrl: documentUrl,
    graphFactory: credential => buildAgent({ model, tools: medicalTools(new DocumentClient(documentUrl, credential)), writes: writeTools, prepareArgs: prepareMedicalArgs, prompt: medicalPrompt, checkpointer }) });
  const server: Server = app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${await listen(server)}`;
  const to = (origin: string): Request => (path, method = 'GET', body, credential = alice) => fetch(origin + path, { method,
    headers: { authorization: `Bearer ${credential}`, ...json(body) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
  const request = to(base), documentApi = to(documentOrigin);

  const upload = async (credential = alice) => {
    const form = new FormData(); form.append('file', new Blob([`synthetic PNG ${randomUUID()}`], { type: 'image/png' }), 'synthetic.png');
    const response = await documentApi('/api/v1/documents', 'POST', form, credential);
    if (response.status !== 202) throw new Error('upload failed: ' + response.status);
    return (await response.json()).id as string;
  };
  return {
    records, base, documentUrl, request, documentApi, upload,
    // Saves a prescription directly through the document platform API, as an earlier reviewed save would have.
    seed: async (fields, credential = alice) => {
      const documentId = await upload(credential);
      const response = await documentApi('/api/v1/prescriptions', 'POST', { documentId, prescriptionDate: '2026-12-01', doctorName: 'Dr Synthetic', ...fields }, credential);
      if (response.status !== 201) throw new Error('seed failed: ' + response.status + ' ' + await response.text());
      return response.json();
    },
    conversation: async (credential = alice) => (await (await request('/chat/conversations', 'POST', { agent: 'medical' }, credential)).json()).id,
    send: async (conversationId, text, credential = alice) => {
      const response = await request('/chat/messages', 'POST', { conversationId, requestId: randomUUID(), text }, credential);
      if (response.status !== 200) throw new Error('message failed: ' + response.status + ' ' + await response.text());
      return response.json();
    },
    approve: (conversationId, pending, decision = {}, credential = alice) => request('/chat/approvals/' + conversationId, 'POST',
      { requestId: randomUUID(), callId: pending.callId, interruptId: pending.interruptId, approved: decision.approved ?? true, ...(decision.args ? { args: decision.args } : {}) }, credential),
    row: async id => (await records.query<any>('SELECT * FROM prescriptions WHERE id=$1', [id])).rows[0],
    audit: async id => (await records.query<any>('SELECT action,version,owner_id FROM medical_audit_logs WHERE record_id=$1 ORDER BY id', [id])).rows,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => documentServer.close(() => resolve()));
      await records.close(); await agentDb.close(); await rm(uploadDir, { recursive: true, force: true });
    },
  };
}
