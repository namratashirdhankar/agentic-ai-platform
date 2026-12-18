import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools, writeTools } from '../src/agents/medical/tools.js';
import { buildAgent } from '../src/platform/graph.js';

const documentId = '11111111-1111-4111-8111-111111111111';
const draft = (diagnosis: string | null) => ({ documentId, prescriptionDate: '2026-10-02', doctorName: 'Dr. Synthetic', diagnosis, notes: null,
  medicines: [{ name: 'Example', dosage: '5 mg', frequency: null, duration: null, instructions: null }], verificationStatus: 'pending' });

test('placeholder text such as "None" is rejected in prescription fields; null and real text are accepted', async () => {
  const sent: unknown[] = [];
  const fake = (async (_url: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: 'p' }); }) as typeof fetch;
  const create = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', fake)).find(t => t.name === 'create_prescription')!;
  for (const value of ['None', ' n/a ', 'NULL', 'Not specified', '-']) await assert.rejects(create.invoke(draft(value)), /Use null for a missing value/);
  await create.invoke(draft(null)); await create.invoke(draft('Hypertension'));
  assert.deepEqual(sent.map((b: any) => b.diagnosis), [null, 'Hypertension']);
});

test('an invalid write proposal never reaches human review; the model gets the reasons and re-proposes', async () => {
  const tools = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', (async () => Response.json({ id: 'saved' })) as typeof fetch));
  const seen: string[] = [];
  const model = { invoke: async (messages: BaseMessage[]) => {
    const last = messages.at(-1)!;
    if (last._getType() === 'human') return new AIMessage({ content: '', tool_calls: [{ id: 'bad', name: 'create_prescription', args: draft('None') }] });
    seen.push(String(last.content));
    return new AIMessage({ content: '', tool_calls: [{ id: 'good', name: 'create_prescription', args: draft(null) }] });
  } };
  const graph = buildAgent({ model, tools, writes: writeTools, prompt: 'test' }), config = { configurable: { thread_id: randomUUID() } };
  await graph.invoke({ messages: [new HumanMessage('Save it')], steps: 0 }, config);
  const state = await graph.getState(config);
  const pending = state.tasks.flatMap(t => t.interrupts || []).map(i => i.value as { callId: string, args: any });
  assert.equal(pending.length, 1); assert.equal(pending[0].callId, 'good'); assert.equal(pending[0].args.diagnosis, null);
  assert.equal(seen.length, 1); const feedback = JSON.parse(seen[0]);
  assert.equal(feedback.error, 'invalid_proposal'); assert.match(feedback.message, /diagnosis: Use null for a missing value/);
  assert.equal(state.values.toolErrors, 1);
  const done = await graph.invoke(new Command({ resume: { approved: true } }), config);
  assert.equal(done.toolCalls, 2);
});
