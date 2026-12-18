import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { MemorySaver } from '@langchain/langgraph';
import { ConversationStore } from '../src/platform/store.js';
import { createApp, modelFailure } from '../src/platform/app.js';
import { ApiError, DocumentClient } from '../src/platform/client.js';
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

async function fakeProvider(handler:(req:IncomingMessage,res:ServerResponse)=>void){
  const server=createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');
  const a=server.address();if(!a||typeof a==='string')throw new Error();return {server,port:a.port};
}
const failure=async(call:()=>Promise<unknown>)=>{try{await call();}catch(error){return modelFailure(error);}throw new Error('expected the call to fail');};
const busy=/busy right now/,usedUp=/usage limit for this key is used up/,rejectedKey=/rejected the API key/;

test('Gemini errors from the real client: per-minute 429 is busy, daily 429 is used up, an invalid key is a rejected key',async()=>{
  let status=429,message='';
  const {server,port}=await fakeProvider((_req,res)=>{res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{code:status,message,status:status===429?'RESOURCE_EXHAUSTED':'INVALID_ARGUMENT'}}));});
  const gemini=new ChatGoogleGenerativeAI({apiKey:'k',model:'gemini-2.5-flash',maxRetries:0,baseUrl:`http://127.0.0.1:${port}`});
  const cases:[number,string,RegExp][]=[
    [429,'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generate_content_free_tier_requests, limit: 10 per minute',busy],
    [429,'Quota exceeded for metric: generate_content_free_tier_requests, limit: 15. Please retry in 21.5s. [{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"21s"}]',busy],
    [429,'Quota exceeded for quota id: GenerateRequestsPerMinutePerProjectPerModel-FreeTier',busy],
    [429,'Quota exceeded for metric: generate_content_free_tier_requests, quota id: GenerateRequestsPerDayPerProjectPerModel-FreeTier. Please retry in 20s.',usedUp],
    [429,'You exceeded your current quota, please check your plan and billing details.',usedUp],
    [400,'API key not valid. Please pass a valid API key.',rejectedKey],
    [400,'Request contains an invalid argument.',/provider returned an error/],
  ];
  try{
    for(const [code,text,expected] of cases){
      status=code;message=text;const mapped=await failure(()=>gemini.invoke([new HumanMessage('hi')]));
      assert.match(mapped!.error,expected,text);assert.equal(mapped!.status,code===429?503:502);
      assert.ok(!mapped!.error.includes('quota id'),'provider text is not echoed');
    }
  }finally{server.close();}
  // Nothing listens on the port any more.
  assert.deepEqual(await failure(()=>gemini.invoke([new HumanMessage('hi')])),{status:502,error:'Could not reach the AI model provider. Check the network and the provider URL.'});
});

test('OpenAI client: per-minute 429 is busy, insufficient_quota is used up; connection refused and timeouts are reported as such',async()=>{
  let status=429,body:unknown={};
  const {server,port}=await fakeProvider((req,res)=>{if(req.url?.includes('hang'))return;res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));});
  const openai=(path='v1',timeout?:number)=>new ChatOpenAI({apiKey:'k',model:'gpt-4o-mini',maxRetries:0,timeout,configuration:{baseURL:`http://127.0.0.1:${port}/${path}`}});
  try{
    body={error:{message:'Rate limit reached for gpt-4o-mini on requests per min (RPM)',type:'requests',code:'rate_limit_exceeded'}};
    assert.match((await failure(()=>openai().invoke([new HumanMessage('hi')])))!.error,busy);
    body={error:{message:'You exceeded your current quota',code:'insufficient_quota'}};
    assert.match((await failure(()=>openai().invoke([new HumanMessage('hi')])))!.error,usedUp);
    assert.deepEqual(await failure(()=>openai('hang',200).invoke([new HumanMessage('hi')])),{status:504,error:'The AI model did not respond in time. Try again shortly.'});
    // The whole request's signal (120 s in the app) expiring while the model is still answering.
    const graph=buildAgent({model:openai('hang',40000) as any,tools:[],writes:new Set(),prompt:'t'});
    assert.deepEqual(await failure(()=>graph.invoke({messages:[new HumanMessage('hi')],steps:0},{configurable:{thread_id:randomUUID()},signal:AbortSignal.timeout(200)})),
      {status:504,error:'The request took too long. Try a narrower question.'});
  }finally{server.closeAllConnections();server.close();}
  assert.deepEqual(await failure(()=>openai().invoke([new HumanMessage('hi')])),{status:502,error:'Could not reach the AI model provider. Check the network and the provider URL.'});
});

test('database and document-service errors are not model errors, including connection failures',async()=>{
  const db=new PGlite();
  try{await assert.rejects(db.query('select * from missing_table'),(error:unknown)=>modelFailure(error)===null);}finally{await db.close();}
  const { DatabaseError } = await import('pg');
  assert.equal(modelFailure(Object.assign(new DatabaseError('relation does not exist',10,'error'),{code:'42P01'})),null);
  assert.equal(modelFailure(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'),{code:'ECONNREFUSED'})),null);
  assert.equal(modelFailure(new Error('timeout exceeded when trying to connect')),null);
  await assert.rejects(fetch('http://127.0.0.1:1/'),(error:unknown)=>modelFailure(error)===null);
  await assert.rejects(new DocumentClient('http://127.0.0.1:1/api/v1/','secret').request('documents','POST',{}),(error:unknown)=>modelFailure(error)===null);
});
