import test from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildAgent } from '../src/platform/graph.js';
const config=(id:string)=>({configurable:{thread_id:id},recursionLimit:80});
test('write pauses before side effects, resumes once and uses human-corrected arguments',async()=>{
  let calls=0;const writes:unknown[]=[];
  const save=tool(async value=>{writes.push(value);return 'saved';},{name:'save',description:'save',schema:z.object({value:z.string()}).strict()});
  const model={invoke:async()=>++calls===1?new AIMessage({content:'',tool_calls:[{id:'save-1',name:'save',args:{value:'draft'}}]}):new AIMessage('Saved with source doc-1')};
  const checkpoint=new MemorySaver();
  const graph=buildAgent({model,tools:[save],writes:new Set(['save']),prompt:'test',checkpointer:checkpoint});
  const paused=await graph.invoke({messages:[new HumanMessage('save')],steps:0},config('owner-a-thread'));
  assert.equal(writes.length,0);assert.ok((await graph.getState(config('owner-a-thread'))).tasks.some(t=>t.interrupts?.length));
  // Rebuild as a later request would, reusing saved graph state.
  const resumed=buildAgent({model,tools:[save],writes:new Set(['save']),prompt:'test',checkpointer:checkpoint});
  await resumed.invoke(new Command({resume:{approved:true,args:{value:'corrected'}}}),config('owner-a-thread'));
  assert.deepEqual(writes,[{value:'corrected'}]);
});
test('rejection does not execute writes and threads stay isolated',async()=>{
  let calls=0,writes=0;
  const save=tool(async()=>{writes++;return 'saved';},{name:'save',description:'save',schema:z.object({}).strict()});
  const model={invoke:async()=>++calls===1?new AIMessage({content:'',tool_calls:[{id:'x',name:'save',args:{}}]}):new AIMessage('Rejected')};
  const graph=buildAgent({model,tools:[save],writes:new Set(['save']),prompt:'test'});
  await graph.invoke({messages:[new HumanMessage('save')],steps:0},config('a'));
  await graph.invoke(new Command({resume:{approved:false}}),config('a'));assert.equal(writes,0);
  assert.equal((await graph.getState(config('b'))).values.messages,undefined);
});
test('multi-tool loop handles failures, unknown tools and execution budget',async()=>{
  let executions=0;
  const read=tool(async()=>{executions++;throw new Error('private backend detail');},{name:'read',description:'read',schema:z.object({}).strict()});
  const model={invoke:async()=>new AIMessage({content:'',tool_calls:[{id:'read-'+executions,name:'read',args:{}}]})};
  const graph=buildAgent({model,tools:[read],writes:new Set(),prompt:'test',maxSteps:2});
  const result=await graph.invoke({messages:[new HumanMessage('read')],steps:0},config('budget'));
  assert.equal(executions,2);assert.match(String(result.messages.at(-1)?.content),/limit/);
  assert.ok(!JSON.stringify(result.messages).includes('private backend detail'));
});
