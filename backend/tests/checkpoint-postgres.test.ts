import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { buildAgent } from '../src/platform/graph.js';

// Simulates a restart: the pending approval must survive a new saver and a new graph, and the write must run exactly once.
test('PostgreSQL checkpoints resume a pending approval after rebuilding the saver and graph', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const url = process.env.TEST_DATABASE_URL!, thread = randomUUID(), config = { configurable: { thread_id: thread } };
  let modelCalls = 0, writes = 0;
  const save = tool(async () => { writes++; return 'saved'; }, { name: 'save', description: 'save', schema: z.object({}).strict() });
  const model = { invoke: async () => ++modelCalls === 1 ? new AIMessage({ content: '', tool_calls: [{ id: 'write-1', name: 'save', args: {} }] }) : new AIMessage('Saved') };
  const first = PostgresSaver.fromConnString(url); await first.setup();
  try {
    await buildAgent({ model, tools: [save], writes: new Set(['save']), prompt: 'synthetic', checkpointer: first })
      .invoke({ messages: [new HumanMessage('Save synthetic record')], steps: 0 }, config);
    assert.equal(writes, 0);
  } finally { await first.end(); }
  const second = PostgresSaver.fromConnString(url); await second.setup();
  try {
    const graph = buildAgent({ model, tools: [save], writes: new Set(['save']), prompt: 'synthetic', checkpointer: second });
    assert.ok((await graph.getState(config)).tasks.some(t => t.interrupts?.length));
    const done = await graph.invoke(new Command({ resume: { approved: true } }), config);
    assert.equal(writes, 1); assert.equal(done.toolCalls, 1); assert.equal(String(done.messages.at(-1)!.content), 'Saved');
    await second.deleteThread(thread);
  } finally { await second.end(); }
});
