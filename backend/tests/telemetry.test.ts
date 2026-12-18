import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { safeMetric, metadataTracer, type RunMetric } from '../src/platform/telemetry.js';
import { ConversationStore } from '../src/platform/store.js';
import { createApp } from '../src/platform/app.js';
import { buildAgent } from '../src/platform/graph.js';

const fields=['requestId','agentId','status','durationMs','modelCalls','toolCalls','toolErrors','inputTokens','outputTokens'].sort();

test('metric whitelist drops document text, identities and secrets',()=>{
  const input={requestId:'request',agentId:'medical',status:'completed',durationMs:1,modelCalls:2,toolCalls:1,toolErrors:0,inputTokens:5,outputTokens:2,
    ownerId:'private-owner',token:'private-secret',messages:['private medical content'],prescription:{medicine:'private'}} as RunMetric;
  const metric=safeMetric(input);
  assert.deepEqual(Object.keys(metric).sort(),fields);assert.ok(!JSON.stringify(metric).includes('private'));
  assert.equal(safeMetric({...input,toolCalls:-3,inputTokens:Number.NaN}).toolCalls,0);
});

test('metadata tracing is off by default, needs a key when on, and sends only whitelisted fields',async()=>{
  await metadataTracer({})({} as RunMetric);
  assert.throws(()=>metadataTracer({LANGSMITH_METADATA_TRACING:'true'}),/LANGSMITH_API_KEY required/);
  const runs:any[]=[];
  const trace=metadataTracer({LANGSMITH_METADATA_TRACING:'true',LANGSMITH_PROJECT:'p'},{createRun:async(run:any)=>{runs.push(run);}});
  await trace({requestId:'r',agentId:'medical',status:'completed',durationMs:10,modelCalls:1,toolCalls:0,toolErrors:0,inputTokens:3,outputTokens:4,secret:'private'} as RunMetric);
  assert.equal(runs.length,1);assert.equal(runs[0].project_name,'p');assert.deepEqual(Object.keys(runs[0].outputs).sort(),fields);
  assert.ok(!JSON.stringify(runs[0]).includes('private'));
});

test('each request records counts and tokens; a telemetry failure does not fail the request',async()=>{
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();const alice='a'.repeat(40);
  let failingTool=true;
  const lookup=tool(async()=>{if(failingTool){failingTool=false;throw new Error('down');}return '{"records":[]}';},{name:'lookup',description:'lookup',schema:z.object({}).strict()});
  const model={invoke:async(messages:BaseMessage[])=>{
    const tools=messages.filter(m=>m._getType()==='tool').length;
    return tools<2?new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'lookup',args:{}}],usage_metadata:{input_tokens:10,output_tokens:2,total_tokens:12}})
      :new AIMessage({content:'Done',usage_metadata:{input_tokens:20,output_tokens:5,total_tokens:25}});
  }};
  const reported:RunMetric[]=[];
  const app=createApp({tokens:{[alice]:'alice'},store,documentApiUrl:'http://localhost/api/v1/',
    telemetry:async metric=>{reported.push(metric);throw new Error('tracing service down');},
    graphFactory:()=>buildAgent({model,tools:[lookup],writes:new Set(),prompt:'test',checkpointer:new MemorySaver()})});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();if(!a||typeof a==='string')throw new Error();
  const post=(path:string,body:unknown)=>fetch(`http://127.0.0.1:${a.port}${path}`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${alice}`},body:JSON.stringify(body)});
  try{
    const conversation=await (await post('/chat/conversations',{agent:'medical'})).json();
    const requestId=randomUUID();
    const response=await post('/chat/messages',{requestId,conversationId:conversation.id,text:'Look it up'});
    assert.equal(response.status,200);const result=await response.json();
    const expected={modelCalls:3,toolCalls:2,toolErrors:1,inputTokens:40,outputTokens:9};
    assert.deepEqual(result.stats,expected);
    const row=await store.metrics(requestId);
    assert.ok(row);assert.equal(row.agentId,'medical');assert.equal(row.status,'completed');
    assert.deepEqual({modelCalls:row.modelCalls,toolCalls:row.toolCalls,toolErrors:row.toolErrors,inputTokens:row.inputTokens,outputTokens:row.outputTokens},expected);
    assert.equal(reported.length,1);assert.deepEqual(Object.keys(reported[0]).sort(),fields);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});

test('tool budgets stop runaway runs: too many calls in one turn, and a total cap',async()=>{
  const noop=tool(async()=>'ok',{name:'noop',description:'noop',schema:z.object({}).strict()});
  const calls=(n:number)=>Array.from({length:n},()=>({id:randomUUID(),name:'noop',args:{}}));
  const wide=buildAgent({model:{invoke:async()=>new AIMessage({content:'',tool_calls:calls(9)})},tools:[noop],writes:new Set(),prompt:'t'});
  const out=await wide.invoke({messages:[new HumanMessage('go')],steps:0},{configurable:{thread_id:randomUUID()}});
  assert.equal(out.toolCalls,0);assert.match(String(out.messages.at(-1)!.content),/Too many tool operations/);
  const loop=buildAgent({model:{invoke:async()=>new AIMessage({content:'',tool_calls:calls(1)})},tools:[noop],writes:new Set(),prompt:'t',maxSteps:50,maxToolCalls:5});
  const capped=await loop.invoke({messages:[new HumanMessage('go')],steps:0},{configurable:{thread_id:randomUUID()},recursionLimit:200});
  assert.equal(capped.toolCalls,5);assert.match(String(capped.messages.at(-1)!.content),/Execution limit reached/);
});
