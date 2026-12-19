import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { Command, MemorySaver } from '@langchain/langgraph';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools, medicine, prepareMedicalArgs, writeTools } from '../src/agents/medical/tools.js';
import { buildAgent } from '../src/platform/graph.js';

const documentId = '11111111-1111-4111-8111-111111111111';
const draft = (diagnosis: string | null) => ({ documentId, prescriptionDate: '2026-10-02', doctorName: 'Dr. Synthetic', diagnosis, notes: null,
  medicines: [{ name: 'Example', dosage: '5 mg', frequency: null, duration: null, instructions: null }], verificationStatus: 'pending' });

test('placeholder text such as "None" is rejected in prescription fields; null and real text are accepted', async () => {
  const sent: unknown[] = [];
  const fake = (async (_url: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: 'p' }); }) as typeof fetch;
  const create = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', fake)).find(t => t.name === 'create_prescription')!;
  for (const value of ['None', ' n/a ', 'NULL', 'Not specified', '-', 'Not provided', 'Unknown', 'N.A.', '—']) await assert.rejects(create.invoke(draft(value)), /Use null for a missing value/);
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

test('placeholders match the document platform list; real values that look similar are kept', () => {
  const accepts = (value: string) => medicine.safeParse({ name: 'Example', instructions: value }).success;
  for (const value of ['None', 'NONE', ' none ', 'None.', 'N/A', 'n/a', 'NA', 'Na', 'n.a', 'N.A.', 'nil', 'NIL', 'null', 'Unknown', 'Not specified',
    'not  specified', 'Not Specified.', 'Not mentioned', 'Not available', 'Not provided', 'Not recorded', 'Not applicable', '-', '--', '\u2014', '\u2013', ' - '])
    assert.equal(accepts(value), false, JSON.stringify(value) + ' should be rejected');
  for (const value of ['Na 135', 'NA+', 'Nil by mouth', 'No known allergies', 'None known', 'No', '-1', '5 mg', 'Once daily', 'Unknown origin'])
    assert.equal(accepts(value), true, JSON.stringify(value) + ' should be kept');
  for (const name of ['None', 'N/A', 'unknown', 'Not provided.', '\u2014']) assert.equal(medicine.safeParse({ name }).success, false, 'medicine name ' + name);
  assert.equal(medicine.safeParse({ name: 'Nalgesic' }).success, true);
});

test('a human-edited approval that fails the tool schema is explained to the model, never sent, and counted as a tool error', async () => {
  const sent: unknown[] = [];
  const tools = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', (async (_u: unknown, init?: RequestInit) => { sent.push(init?.body); return Response.json({ id: 'x' }); }) as typeof fetch));
  const seen: string[] = [];
  const model = { invoke: async (messages: BaseMessage[]) => {
    const last = messages.at(-1)!;
    if (last._getType() === 'human') return new AIMessage({ content: '', tool_calls: [{ id: 'c', name: 'create_prescription', args: draft('Flu') }] });
    seen.push(String(last.content)); return new AIMessage('done');
  } };
  const graph = buildAgent({ model, tools, writes: writeTools, prompt: 'test' }), config = { configurable: { thread_id: randomUUID() } };
  await graph.invoke({ messages: [new HumanMessage('Save it')], steps: 0 }, config);
  const out = await graph.invoke(new Command({ resume: { approved: true, args: draft('None') } }), config);
  assert.equal(sent.length, 0); assert.equal(out.toolErrors, 1); assert.equal(out.toolCalls, 1);
  const feedback = JSON.parse(seen[0]);
  assert.equal(feedback.error, 'invalid_arguments'); assert.match(feedback.message, /^The reviewed values were rejected: diagnosis: Use null for a missing value/);
});

test('one turn with an invalid and a valid write: only the valid one is reviewed and saved', async () => {
  const sent: any[] = [];
  const tools = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: 'x' }); }) as typeof fetch));
  const model = { invoke: async (messages: BaseMessage[]) => messages.at(-1)!._getType() === 'human'
    ? new AIMessage({ content: '', tool_calls: [{ id: 'a', name: 'create_prescription', args: draft('N/A') }, { id: 'b', name: 'create_prescription', args: draft('Flu') }] })
    : new AIMessage('ok') };
  const graph = buildAgent({ model, tools, writes: writeTools, prompt: 'test' }), config = { configurable: { thread_id: randomUUID() } };
  await graph.invoke({ messages: [new HumanMessage('Save both')], steps: 0 }, config);
  const state = await graph.getState(config);
  assert.deepEqual(state.tasks.flatMap(t => t.interrupts || []).map(i => (i.value as { callId: string }).callId), ['b']);
  const out = await graph.invoke(new Command({ resume: { approved: true } }), config);
  assert.equal(sent.length, 1); assert.equal(sent[0].diagnosis, 'Flu'); assert.equal(out.toolErrors, 1); assert.equal(out.toolCalls, 2);
  assert.deepEqual(out.messages.filter((m: BaseMessage) => m._getType() === 'tool').map((m: any) => [m.tool_call_id, JSON.parse(m.content).error ?? 'ok']),
    [['a', 'invalid_proposal'], ['b', 'ok']]);
});

// A checkpoint paused for review by the previous release (which did not validate proposals) is resumed by this release.
test('an approval pending from before the deploy still reaches the reviewer, and the reviewer\'s corrected values are saved', async () => {
  const sent: any[] = [];
  const fake = (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: 'x' }); }) as typeof fetch;
  const model = { invoke: async (messages: BaseMessage[]) => messages.at(-1)!._getType() === 'human'
    ? new AIMessage({ content: '', tool_calls: [{ id: 'c', name: 'create_prescription', args: draft('None') }] }) : new AIMessage('ok') };
  // The old release's tool accepted placeholders, so the proposal was checkpointed without an invalid mark.
  const oldTools = [tool(async () => '', { name: 'create_prescription', description: 'd', schema: z.object({}).passthrough() as any })];
  for (const [resume, saved] of [[{ approved: true, args: draft(null) }, 1], [{ approved: true }, 0]] as const) {
    sent.length = 0;
    const checkpointer = new MemorySaver(), config = { configurable: { thread_id: randomUUID() } };
    await buildAgent({ model, tools: oldTools, writes: writeTools, prompt: 'test', checkpointer }).invoke({ messages: [new HumanMessage('Save it')], steps: 0 }, config);
    const graph = buildAgent({ model, tools: medicalTools(new DocumentClient('http://service/api/v1/', 'secret', fake)), writes: writeTools, prompt: 'test', checkpointer });
    const pending = (await graph.getState(config)).tasks.flatMap(t => t.interrupts || []);
    assert.equal(pending.length, 1, 'still awaiting review after the deploy');
    const out = await graph.invoke(new Command({ resume }), config);
    assert.equal(sent.length, saved);
    const result = JSON.parse(String(out.messages.find((m: BaseMessage) => m._getType() === 'tool')!.content));
    if (saved) { assert.equal(sent[0].diagnosis, null); assert.equal(out.toolErrors, 0); }
    else { assert.equal(result.error, 'invalid_arguments'); assert.equal(out.toolErrors, 1); }
  }
});

test('prepareMedicalArgs turns placeholder text in optional fields into null and leaves everything else alone', () => {
  const args = { ...draft('None'), notes: ' n/a ', doctorName: 'Not specified', prescriptionDate: '—',
    medicines: [{ name: 'Example', dosage: '5 mg', frequency: 'None', duration: '', instructions: 'Nil by mouth' }, 'odd'] };
  const out = prepareMedicalArgs('create_prescription', args) as any;
  assert.equal(out.diagnosis, null); assert.equal(out.notes, null); assert.equal(out.doctorName, null); assert.equal(out.prescriptionDate, null);
  assert.deepEqual(out.medicines[0], { name: 'Example', dosage: '5 mg', frequency: null, duration: null, instructions: 'Nil by mouth' });
  assert.equal(out.medicines[1], 'odd'); assert.equal(out.documentId, documentId);
  assert.equal(args.diagnosis, 'None', 'the input is not mutated');
  // A placeholder medicine name is not silently blanked: it still fails validation.
  const named = prepareMedicalArgs('create_prescription', { ...draft(null), medicines: [{ name: 'None' }] }) as any;
  assert.equal(named.medicines[0].name, 'None');
  // Fields that were absent stay absent (an update only sends what changes).
  assert.deepEqual(prepareMedicalArgs('update_prescription', { id: 'x', version: 1, diagnosis: 'N/A' }), { id: 'x', version: 1, diagnosis: null });
  // Reads and deletes are passed through untouched.
  const search = { query: 'None' }; assert.equal(prepareMedicalArgs('search_prescriptions', search), search);
  const del = { id: 'x', version: 1, reason: 'None' }; assert.equal(prepareMedicalArgs('delete_prescription', del), del);
});

test('with prepareArgs, a "None" proposal goes straight to review as null and is saved without a retry', async () => {
  const sent: any[] = [];
  const tools = medicalTools(new DocumentClient('http://service/api/v1/', 'secret', (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: 'x' }); }) as typeof fetch));
  let calls = 0;
  const model = { invoke: async (messages: BaseMessage[]) => { calls++; return messages.at(-1)!._getType() === 'human'
    ? new AIMessage({ content: '', tool_calls: [{ id: 'c', name: 'create_prescription', args: { ...draft('None'), notes: 'Not mentioned' } }] }) : new AIMessage('saved'); } };
  const graph = buildAgent({ model, tools, writes: writeTools, prompt: 'test', prepareArgs: prepareMedicalArgs }), config = { configurable: { thread_id: randomUUID() } };
  await graph.invoke({ messages: [new HumanMessage('Save it')], steps: 0 }, config);
  const pending = (await graph.getState(config)).tasks.flatMap(t => t.interrupts || []).map(i => i.value as { args: any });
  assert.equal(pending.length, 1); assert.equal(pending[0].args.diagnosis, null); assert.equal(pending[0].args.notes, null);
  const out = await graph.invoke(new Command({ resume: { approved: true } }), config);
  assert.equal(calls, 2); assert.equal(out.toolErrors, 0); assert.equal(sent.length, 1);
  assert.equal(sent[0].diagnosis, null); assert.equal(sent[0].notes, null);
});
