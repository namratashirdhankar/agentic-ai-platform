import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createApp } from '../src/platform/app.js';
import { ConversationStore } from '../src/platform/store.js';
import { buildAgent } from '../src/platform/graph.js';
import { DocumentClient } from '../src/platform/client.js';
import { expensePilotAuthentication } from '../src/platform/delegated-auth.js';
import { expensePilotTools, expensePilotWriteTools } from '../src/agents/expensepilot/tools.js';
import { expensePilotPrompt } from '../src/agents/expensepilot/prompt.js';

test('ExpensePilot session → shared graph → approval → owned transaction APIs', { skip: !process.env.EXPENSEPILOT_PATH }, async () => {
  const root = process.env.EXPENSEPILOT_PATH!;
  const workerModule = await import(pathToFileURL(join(root, 'apps/worker/src/app-main.ts')).href);
  const worker = workerModule.default.default || workerModule.default;
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  for (const file of (await readdir(join(root, 'apps/worker/migrations'))).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(await readFile(join(root, 'apps/worker/migrations', file), 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO users(id,name,email) VALUES ('finance-alice','Alice','alice@integration.invalid'),('finance-bob','Bob','bob@integration.invalid');
    INSERT INTO sessions(id,user_id,expires_at) VALUES ('alice-session','finance-alice','2099-01-01T00:00:00Z'),('bob-session','finance-bob','2099-01-01T00:00:00Z');
    INSERT INTO categories(id,user_id,name,kind) VALUES ('finance-food','finance-alice','Food','expense'),('finance-transport','finance-alice','Transport','expense');
  `);
  const prepare = (sql: string, params: any[] = []): any => ({
    bind: (...values: any[]) => prepare(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) || null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
    sql, params,
  });
  const db = {
    prepare,
    batch: async (statements: any[]) => {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => ({ meta: { changes: Number(sqlite.prepare(statement.sql).run(...statement.params).changes) } }));
        sqlite.exec('COMMIT'); return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  const secret = 'synthetic-cross-service-secret-at-least-32-characters';
  const env: any = { DB: db, AGENT_SHARED_SECRET: secret, ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } };
  const agentDb = new PGlite(), store = new ConversationStore(agentDb);
  await store.setup();
  const checkpointer = new MemorySaver();
  const scriptedModel = {
    invoke: async (messages: BaseMessage[]) => {
      const last = messages.at(-1)!;
      const human = [...messages].reverse().find(message => message._getType() === 'human')!;
      const action = String(human.content);
      const call = (name: string, args: Record<string, unknown>) => new AIMessage({ content: '', tool_calls: [{ id: 'reused-by-scripted-model', name, args }] });
      if (last._getType() === 'human' && action.startsWith('How much')) return call('get_spending_summary', { fromDate: '2026-12-01', toDate: '2026-12-31' });
      if (last._getType() === 'human') return call(action.startsWith('Create') ? 'get_finance_options' : 'search_transactions', action.startsWith('Create') ? {} : { query: 'Synthetic lunch' });
      const data = JSON.parse(String(last.content));
      if (data.status === 'rejected') return new AIMessage('Change rejected. No transaction was changed.');
      if (last.name === 'get_finance_options') return call('create_transaction', { amount: 250, description: 'Synthetic lunch', type: 'EXPENSE', occurredAt: '2026-12-07T12:00:00+05:30', categoryId: 'finance-food' });
      if (last.name === 'search_transactions') {
        if (action.startsWith('Find')) return new AIMessage('Found ' + data.transactions.length + ' owned transactions.');
        return call('get_transaction', { id: data.transactions[0].id });
      }
      if (last.name === 'get_spending_summary') return new AIMessage(`You spent INR ${data.expenses} from ${data.fromDate} to ${data.toDate}.`);
      if (last.name === 'get_transaction') return call(action.startsWith('Delete') ? 'delete_transaction' : 'update_transaction', { id: data.id, version: data.version, ...(action.startsWith('Delete') ? {} : action.startsWith('Categorize') ? { categoryId: 'finance-transport' } : { amount: 275 }) });
      if (data.error) return new AIMessage('The change was not confirmed successful.');
      return new AIMessage(last.name === 'delete_transaction' ? 'Transaction deleted.' : last.name === 'update_transaction' ? 'Transaction updated.' : 'Transaction saved.');
    },
  };
  const app = createApp({
    tokens: {}, store, agentId: 'expensepilot', authenticateRequest: expensePilotAuthentication(secret), documentApiUrl: 'http://unused.invalid/',
    graphFactory: token => buildAgent({
      model: scriptedModel,
      tools: expensePilotTools(new DocumentClient('https://expense.integration/agent/tools/', token, async (url, options) => worker.fetch(new Request(url, options), env))),
      writes: expensePilotWriteTools, prompt: expensePilotPrompt, checkpointer,
    }),
  });
  // Production mounts this domain app at /expensepilot. This test app uses the same namespace.
  const domain = app;
  const express = (await import('express')).default;
  const mounted = express(); mounted.use('/expensepilot', domain);
  const mountedServer = mounted.listen(0, '127.0.0.1');
  await once(mountedServer, 'listening');
  const mountedAddress = mountedServer.address();
  if (!mountedAddress || typeof mountedAddress === 'string') throw new Error('Missing mounted address');
  env.AGENT_PLATFORM_URL = `http://127.0.0.1:${mountedAddress.port}`;
  const request = (path: string, method = 'GET', body?: unknown, session = 'alice-session') => worker.fetch(new Request('https://expense.integration' + path, {
    method, headers: { cookie: `ep_session=${session}`, origin: 'https://expense.integration', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env) as Promise<Response>;
  const records = () => sqlite.prepare("SELECT * FROM transactions WHERE user_id='finance-alice' ORDER BY id").all() as any[];
  try {
    assert.equal((await request('/agent/tools/transactions')).status, 401, 'cookie must not authorize service tools');
    assert.equal((await request('/agent/platform/conversations', 'POST', { agent: 'expensepilot' }, 'unknown-session')).status, 401);
    const created = await request('/agent/platform/conversations', 'POST', { agent: 'expensepilot' });
    assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
    const conversation = await created.json() as any;
    const message = (text: string) => request('/agent/platform/messages', 'POST', { requestId: randomUUID(), conversationId: conversation.id, text });
    const approve = (pending: any, approved = true, requestId = randomUUID()) => request('/agent/platform/approvals/' + conversation.id, 'POST', { requestId, callId: pending.callId, interruptId: pending.interruptId, approved });
    const paused = await (await message('Create synthetic lunch 250 today')).json() as any;
    assert.equal(paused.status, 'awaiting_approval'); assert.equal(records().length, 0);
    assert.equal(paused.pending[0].tool, 'create_transaction');
    const saved = await approve(paused.pending[0]); assert.equal(saved.status, 200);
    assert.equal(records().length, 1); assert.equal(records()[0].amount, 250);
    const firstId = records()[0].id;
    assert.equal((await request(`/agent/platform/conversations/${conversation.id}/messages`, 'GET', undefined, 'bob-session')).status, 404);
    assert.equal((await request('/agent/transactions/' + firstId, 'GET', undefined, 'bob-session')).status, 404);
    const history = await request(`/agent/platform/conversations/${conversation.id}/messages`);
    assert.equal(history.status, 200); assert.match(JSON.stringify(await history.json()), /Transaction saved/);
    const found = await (await message('Find synthetic lunch')).json() as any;
    assert.match(found.messages.at(-1).content, /Found 1/);
    const correction = await (await message('Update synthetic lunch to 275')).json() as any;
    assert.equal(correction.pending[0].tool, 'update_transaction'); assert.equal(records()[0].amount, 250);
    assert.equal((await approve(correction.pending[0])).status, 200); assert.equal(records()[0].amount, 275);
    const rejected = await (await message('Delete synthetic lunch')).json() as any;
    assert.equal(rejected.pending[0].tool, 'delete_transaction');
    assert.equal((await approve(rejected.pending[0], false)).status, 200); assert.equal(records().length, 1);
    const deletion = await (await message('Delete synthetic lunch')).json() as any;
    assert.equal((await approve(rejected.pending[0])).status, 409, 'a stale approval card must not authorize a newer proposal with the same provider call ID');
    const approvalId = randomUUID();
    const removed = await approve(deletion.pending[0], true, approvalId); assert.equal(removed.status, 200); assert.equal(records().length, 0);
    assert.equal((await approve(deletion.pending[0], true, approvalId)).status, 200); assert.equal(records().length, 0);
    const second = await (await message('Create synthetic lunch 250 today')).json() as any;
    assert.equal((await approve(second.pending[0])).status, 200); assert.equal(records().length, 1);
    assert.notEqual(records()[0].id, firstId, 'reused provider call IDs must not reuse operation receipts across later turns');
    const stale = await (await message('Update synthetic lunch to 275')).json() as any;
    sqlite.prepare('UPDATE transactions SET amount=300 WHERE id=?').run(records()[0].id);
    assert.equal((await approve(stale.pending[0])).status, 200);
    assert.equal(records()[0].amount, 300, 'stale approved changes must not overwrite a later correction');
    const recategorize = await (await message('Categorize synthetic lunch as Transport')).json() as any;
    assert.equal(recategorize.pending[0].tool, 'update_transaction'); assert.equal(recategorize.pending[0].args.categoryId, 'finance-transport');
    assert.equal(records()[0].category_id, 'finance-food', 'categorizing must wait for approval');
    assert.equal((await approve(recategorize.pending[0])).status, 200); assert.equal(records()[0].category_id, 'finance-transport');
    const summary = await (await message('How much did I spend this month?')).json() as any;
    assert.equal(summary.status, 'completed');
    assert.match(summary.messages.at(-1).content, /You spent INR 300 from 2026-12-01 to 2026-12-31/);
    assert.deepEqual(await (await request('/agent/status')).json(), { provider: 'platform', configured: true, available: true });
    assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    await new Promise<void>(resolve => mountedServer.close(() => resolve()));
    await agentDb.close(); sqlite.close();
  }
});
