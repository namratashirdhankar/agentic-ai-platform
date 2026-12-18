import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { ConversationStore } from '../src/platform/store.js';
import { createApp, modelFailure } from '../src/platform/app.js';
import { ApiError } from '../src/platform/client.js';
import { buildAgent } from '../src/platform/graph.js';

// Shaped like the errors LangChain's OpenAI client raises for provider responses.
const providerError=(status:number,message:string,lc_error_code?:string)=>Object.assign(new Error(message),{status,lc_error_code});

test('provider errors map to actionable messages without echoing the provider text',()=>{
  assert.deepEqual(modelFailure(providerError(429,'429 Rate limit exceeded: free-models-per-day. Add 10 credits','MODEL_RATE_LIMIT'))?.status,503);
  assert.match(modelFailure(providerError(429,'Rate limit exceeded: free-models-per-day','MODEL_RATE_LIMIT'))!.error,/usage limit for this key is used up/);
  assert.match(modelFailure(providerError(429,'Provider returned error','MODEL_RATE_LIMIT'))!.error,/busy right now/);
  assert.match(modelFailure(providerError(403,'Key limit exceeded (total limit)'))!.error,/rejected the API key or its credit limit/);
  assert.match(modelFailure(providerError(401,'bad key','MODEL_AUTHENTICATION'))!.error,/rejected the API key/);
  assert.match(modelFailure(providerError(404,'no such model','MODEL_NOT_FOUND'))!.error,/model was not found/);
  assert.equal(modelFailure(providerError(500,'upstream'))?.status,502);
  assert.ok(!JSON.stringify(modelFailure(providerError(429,'SECRET-DETAIL per-day'))).includes('SECRET-DETAIL'));
  assert.equal(modelFailure(new ApiError(404,'Document API returned 404')),null);
  assert.equal(modelFailure(new Error('plain bug')),null);
  assert.equal(modelFailure(Object.assign(new Error('bad json'),{status:400,expose:true})),null);
});

test('a provider failure returns 503 over JSON and SSE, and the conversation keeps working afterwards',async()=>{
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();const token='t'.repeat(40),checkpointer=new MemorySaver();
  let fail=true;
  const model={invoke:async()=>{if(fail)throw providerError(429,'Rate limit exceeded: free-models-per-day','MODEL_RATE_LIMIT');return new AIMessage('Recovered answer');}};
  const app=createApp({tokens:{[token]:'owner'},store,documentApiUrl:'http://localhost/api/v1/',graphFactory:()=>buildAgent({model,tools:[],writes:new Set(),prompt:'t',checkpointer})});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();if(!a||typeof a==='string')throw new Error();
  const conversation=await store.create('owner','medical');
  const post=(text:string,sse=false,raw?:string)=>fetch(`http://127.0.0.1:${a.port}/chat/messages`,{method:'POST',
    headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...(sse?{accept:'text/event-stream'}:{})},
    body:raw??JSON.stringify({conversationId:conversation.id,requestId:randomUUID(),text})});
  const errors:unknown[]=[];const original=console.error;console.error=(...args:unknown[])=>{errors.push(args.join(' '));};
  try{
    const json=await post('Hello');assert.equal(json.status,503);assert.match((await json.json()).error,/usage limit for this key is used up/);
    const sse=await (await post('Hello',true)).text();
    assert.match(sse,/event: error\ndata: \{"error":"The AI model provider's usage limit for this key is used up/);
    assert.ok(errors.some(e=>String(e).includes('Model provider error: 503')));
    assert.ok(!errors.some(e=>String(e).includes('free-models-per-day')),'provider text is not logged');
    // The conversation lease was released and the failed run left no stuck state.
    fail=false;
    const ok=await post('Hello again');assert.equal(ok.status,200);assert.equal((await ok.json()).messages.at(-1).content,'Recovered answer');
    const malformed=await post('',false,'{"conversationId":');assert.equal(malformed.status,400);assert.equal((await malformed.json()).error,'invalid input');
    const huge=await post('',false,JSON.stringify({text:'x'.repeat(70*1024)}));assert.equal(huge.status,413);
  }finally{console.error=original;await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});
