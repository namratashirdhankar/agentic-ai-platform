import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { expensePilotAuthentication } from '../src/platform/delegated-auth.js';
import { expensePilotTools, expensePilotWriteTools } from '../src/agents/expensepilot/tools.js';
import { expensePilotPrompt } from '../src/agents/expensepilot/prompt.js';
import { DocumentClient } from '../src/platform/client.js';
import { buildAgent } from '../src/platform/graph.js';

const secret='test-only-shared-secret-'.repeat(3);
const claims=()=>({sub:'alice',iss:'expensepilot',aud:'expensepilot-agent',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+300});
function signed(payload:unknown,header:unknown={alg:'HS256',typ:'JWT'},key=secret){
  const body=[header,payload].map(value=>Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  return body+'.'+createHmac('sha256',key).update(body).digest('base64url');
}
function authenticate(token?:string){
  let status=200,accepted=false;
  const locals:Record<string,any>={};
  const response={locals,status(value:number){status=value;return this;},json(){return this;}};
  expensePilotAuthentication(secret)({get:()=>token?`Bearer ${token}`:undefined} as any,response as any,()=>{accepted=true;});
  return {status,accepted,principal:locals.principal};
}
test('delegated finance authentication binds a short-lived signed subject and rejects forged or invalid claims',()=>{
  const token=signed(claims());
  assert.deepEqual(authenticate(token),{status:200,accepted:true,principal:{ownerId:'expensepilot:alice',token}});
  const now=Math.floor(Date.now()/1000);
  for(const invalid of [undefined,token.slice(0,-2)+'xx',signed(claims(),undefined,'wrong-secret'),signed({...claims(),aud:'medical'}),signed({...claims(),iss:'other'}),signed({...claims(),sub:''}),signed({...claims(),sub:'alice bob'}),signed({...claims(),sub:'../alice'}),signed({...claims(),sub:'a'.repeat(129)}),signed({...claims(),exp:now-1}),signed({...claims(),exp:now+301}),signed({...claims(),iat:now+60,exp:now+120}),signed({...claims(),iat:'now'}),signed(claims(),{alg:'none',typ:'JWT'})]){
    assert.equal(authenticate(invalid).status,401);
    assert.equal(authenticate(invalid).accepted,false);
  }
  assert.throws(()=>expensePilotAuthentication('short'),/32/);
});

test('finance tools use fixed owned API paths, preserve filters and reject model-owned operation IDs',async()=>{
  const calls:{url:string,init?:RequestInit}[]=[];
  const client=new DocumentClient('https://expense.example/agent/tools/','delegated-token',async(url,init)=>{calls.push({url:String(url),init});return Response.json({ok:true});});
  const tools=expensePilotTools(client),get=(name:string)=>tools.find(tool=>tool.name===name)!;
  await get('search_transactions').invoke({query:'Lunch & dinner',fromDate:'2026-12-01',toDate:'2026-12-07',limit:5});
  assert.equal(new URL(calls[0].url).pathname,'/agent/tools/transactions');
  assert.equal(new URL(calls[0].url).searchParams.get('query'),'Lunch & dinner');
  assert.equal((calls[0].init?.headers as Record<string,string>).authorization,'Bearer delegated-token');
  const proposal={amount:120.5,description:'Lunch',type:'EXPENSE',occurredAt:'2026-12-07T12:30:00+05:30'};
  await assert.rejects(()=>get('create_transaction').invoke({...proposal,operationId:'a'.repeat(64)}));
  await assert.rejects(()=>get('create_transaction').invoke(proposal));
  await get('create_transaction').invoke(proposal,{configurable:{operationId:'a'.repeat(64)}});
  assert.equal(JSON.parse(String(calls[1].init?.body)).operationId,'a'.repeat(64));
  await assert.rejects(()=>get('update_transaction').invoke({id:'../../other',version:1,amount:1}));
  await assert.rejects(()=>get('update_transaction').invoke({id:'tx-1',version:1}));
  await assert.rejects(()=>get('create_transaction').invoke({...proposal,amount:1.234},{configurable:{operationId:'b'.repeat(64)}}));
});

test('finance write tools pause for approval, rejection makes no API call, and runtime operations do not collide across turns',async()=>{
  const requests:{path:string,body:any}[]=[];
  const client=new DocumentClient('https://expense.example/agent/tools/','token',async(url,init)=>{
    requests.push({path:new URL(String(url)).pathname,body:JSON.parse(String(init?.body))});
    return Response.json({status:'saved',id:'tx-1',version:2});
  });
  let calls=0;
  const proposal={amount:125,description:'Lunch',type:'EXPENSE',occurredAt:'2026-12-07T12:30:00+05:30'};
  const model={invoke:async()=>++calls%2===1?new AIMessage({content:'',tool_calls:[{id:'reused-model-call',name:'create_transaction',args:proposal}]}):new AIMessage('Reviewed operation complete.')};
  const graph=buildAgent({model,tools:expensePilotTools(client),writes:expensePilotWriteTools,prompt:expensePilotPrompt});
  const cfg={configurable:{thread_id:'finance-alice'},recursionLimit:80};
  await graph.invoke({messages:[new HumanMessage('Add lunch')],steps:0},cfg);
  assert.equal(requests.length,0);
  const paused=await graph.getState(cfg),call=paused.values.calls[0];
  assert.equal(paused.tasks[0].interrupts?.[0].value.tool,'create_transaction');
  await graph.invoke(new Command({resume:{approved:true}}),cfg);
  assert.equal(requests.length,1);
  const expected=createHash('sha256').update('finance-alice\0'+call.operationKey+'\0reused-model-call').digest('hex');
  assert.equal(requests[0].body.operationId,expected);
  await graph.invoke({messages:[new HumanMessage('Another lunch')],steps:0},cfg);
  await graph.invoke(new Command({resume:{approved:true}}),cfg);
  assert.equal(requests.length,2);assert.notEqual(requests[0].body.operationId,requests[1].body.operationId);
  await graph.invoke({messages:[new HumanMessage('No, do not add this lunch')],steps:0},cfg);
  await graph.invoke(new Command({resume:{approved:false}}),cfg);
  assert.equal(requests.length,2);
  assert.equal((await graph.getState({configurable:{thread_id:'finance-bob'}})).values.messages,undefined);
});

test('finance updates and deletions forward exact approved target/version with runtime keys',async()=>{
  const requests:{method:string|undefined,path:string,body:any}[]=[];
  const client=new DocumentClient('https://expense.example/agent/tools/','token',async(url,init)=>{requests.push({method:init?.method,path:new URL(String(url)).pathname,body:JSON.parse(String(init?.body))});return Response.json({ok:true});});
  const tools=expensePilotTools(client),config={configurable:{operationId:'c'.repeat(64)}};
  await tools.find(tool=>tool.name==='update_transaction')!.invoke({id:'tx-1',version:3,amount:250},config);
  await tools.find(tool=>tool.name==='delete_transaction')!.invoke({id:'tx-1',version:4},config);
  assert.deepEqual(requests,[
    {method:'PATCH',path:'/agent/tools/transactions/tx-1',body:{version:3,amount:250,operationId:'c'.repeat(64)}},
    {method:'DELETE',path:'/agent/tools/transactions/tx-1',body:{version:4,confirm:true,operationId:'c'.repeat(64)}},
  ]);
});

test('finance conversations are domain scoped and delegated tokens cannot enter medical routes',async()=>{
  const { PGlite }=await import('@electric-sql/pglite');
  const { MemorySaver }=await import('@langchain/langgraph');
  const { ConversationStore }=await import('../src/platform/store.js');
  const { createApp }=await import('../src/platform/app.js');
  const express=(await import('express')).default;
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();
  const graphFactory=()=>buildAgent({model:{invoke:async()=>new AIMessage('Finance answer')},tools:[],writes:new Set(),prompt:expensePilotPrompt,checkpointer:new MemorySaver()});
  const app=express();
  app.use('/expensepilot',createApp({tokens:{},store,graphFactory,documentApiUrl:'https://documents.example/api/v1/',agentId:'expensepilot',authenticateRequest:expensePilotAuthentication(secret)}));
  app.use(createApp({tokens:{['m'.repeat(40)]:'medical-owner'},store,graphFactory,documentApiUrl:'https://documents.example/api/v1/'}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('server failed');
  const request=(path:string,method='GET',body?:unknown,token=signed(claims()))=>fetch(`http://127.0.0.1:${address.port}`+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  try{
    assert.equal((await request('/chat/conversations')).status,401);
    assert.equal((await request('/expensepilot/chat/conversations','POST',{agent:'medical'})).status,400);
    const created=await request('/expensepilot/chat/conversations','POST',{agent:'expensepilot'});assert.equal(created.status,201);
    const conversation=await created.json();
    assert.equal((await request(`/expensepilot/chat/conversations/${conversation.id}/messages`,'GET',undefined,signed({...claims(),sub:'bob'}))).status,404);
    const medical=await store.create('expensepilot:alice','medical');
    assert.equal((await request(`/expensepilot/chat/conversations/${medical.id}/messages`)).status,404);
    const list=await (await request('/expensepilot/chat/conversations')).json();
    assert.equal(list.length,1);assert.equal(list[0].agent_id,'expensepilot');
    assert.equal((await request('/expensepilot/chat/documents','POST',{})).status,404);
    assert.equal((await request('/expensepilot/chat/conversations','GET',undefined,'m'.repeat(40))).status,401);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});

test('finance approvals bind the exact interrupt even when a later proposal reuses the model call ID',async()=>{
  const { randomUUID }=await import('node:crypto');
  const { PGlite }=await import('@electric-sql/pglite');
  const { MemorySaver }=await import('@langchain/langgraph');
  const { ConversationStore }=await import('../src/platform/store.js');
  const { createApp }=await import('../src/platform/app.js');
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();
  const checkpoint=new MemorySaver();let calls=0;
  const writes:number[]=[];
  const client=new DocumentClient('https://expense.example/agent/tools/','token',async(_url,init)=>{writes.push(JSON.parse(String(init?.body)).amount);return Response.json({ok:true});});
  const model={invoke:async()=>{
    calls++;
    if(calls===1 || calls===3)return new AIMessage({content:'',tool_calls:[{id:'reused-call',name:'create_transaction',args:{amount:calls===1?10:9999,description:'Lunch',type:'EXPENSE',occurredAt:'2026-12-07T12:30:00+05:30'}}]});
    return new AIMessage('Reviewed.');
  }};
  const app=createApp({tokens:{},store,documentApiUrl:'https://documents.example/api/v1/',agentId:'expensepilot',authenticateRequest:expensePilotAuthentication(secret),graphFactory:()=>buildAgent({model,tools:expensePilotTools(client),writes:expensePilotWriteTools,prompt:expensePilotPrompt,checkpointer:checkpoint})});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('server failed');
  const request=(path:string,body:unknown)=>fetch(`http://127.0.0.1:${address.port}`+path,{method:'POST',headers:{authorization:'Bearer '+signed(claims()),'content-type':'application/json'},body:JSON.stringify(body)});
  try{
    const conversation=await (await request('/chat/conversations',{agent:'expensepilot'})).json();
    const first=await (await request('/chat/messages',{requestId:randomUUID(),conversationId:conversation.id,text:'Add lunch for 10'})).json();
    const firstPending=first.pending[0];assert.ok(firstPending.interruptId);
    assert.equal((await request(`/chat/approvals/${conversation.id}`,{requestId:randomUUID(),callId:'reused-call',approved:false})).status,400);
    assert.equal((await request(`/chat/approvals/${conversation.id}`,{requestId:randomUUID(),callId:'reused-call',interruptId:firstPending.interruptId,approved:false})).status,200);
    const second=await (await request('/chat/messages',{requestId:randomUUID(),conversationId:conversation.id,text:'Add another lunch for 9999'})).json();
    const secondPending=second.pending[0];assert.equal(secondPending.callId,firstPending.callId);assert.notEqual(secondPending.interruptId,firstPending.interruptId);
    const stale=await request(`/chat/approvals/${conversation.id}`,{requestId:randomUUID(),callId:firstPending.callId,interruptId:firstPending.interruptId,approved:true});
    assert.equal(stale.status,409);assert.deepEqual(writes,[]);
    assert.equal((await request(`/chat/approvals/${conversation.id}`,{requestId:randomUUID(),callId:secondPending.callId,interruptId:secondPending.interruptId,approved:true})).status,200);
    assert.deepEqual(writes,[9999]);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});

test('the model factory fails fast with a clear message when no model key is configured',async()=>{
  const { createChatModel }=await import('../src/platform/model.js');
  assert.throws(()=>createChatModel({}),/LLM_GATEWAY_API_KEY/);
  assert.equal(createChatModel({LLM_GATEWAY_API_KEY:'k'.repeat(20)}).model,'gpt-4o-mini');
});

test('delegated subject must match the ExpensePilot user ID format',()=>{
  assert.equal(authenticate(signed({...claims(),sub:'user_A-1'})).status,200);
  assert.equal(authenticate(signed({...claims(),sub:'a'.repeat(128)})).status,200);
});

test('service URL configuration is validated at startup',async()=>{
  const { validateServiceUrl }=await import('../src/platform/config.js');
  assert.equal(validateServiceUrl('EXPENSEPILOT_API_URL','http://127.0.0.1:8787/agent/tools/').host,'127.0.0.1:8787');
  assert.throws(()=>validateServiceUrl('EXPENSEPILOT_API_URL','127.0.0.1:8787/agent/tools/'),/EXPENSEPILOT_API_URL/);
  assert.throws(()=>validateServiceUrl('EXPENSEPILOT_API_URL','not a url'),/absolute/);
  assert.throws(()=>validateServiceUrl('EXPENSEPILOT_API_URL','ftp://expense.example/agent/tools/'),/http or https/);
  assert.throws(()=>validateServiceUrl('EXPENSEPILOT_API_URL','https://user:pw@expense.example/'),/credentials/);
});

test('a write that fails in transit reports an unknown outcome instead of "did not complete"',async()=>{
  const { MemorySaver }=await import('@langchain/langgraph');
  const { expensePilotUnknownOutcome }=await import('../src/agents/expensepilot/prompt.js');
  for(const [label,fetchFn] of [
    ['network error',async()=>{throw new TypeError('fetch failed');}],
    ['timeout',async()=>{throw new DOMException('timed out','TimeoutError');}],
    ['502',async()=>new Response('bad gateway',{status:502})],
    ['504',async()=>new Response('gateway timeout',{status:504})],
    ['500',async()=>new Response('internal error',{status:500})],
    ['503',async()=>new Response('service unavailable',{status:503})],
    ['malformed response',async()=>new Response('not-json',{status:200})],
    ['dropped response body',async()=>new Response(new ReadableStream({start(controller){controller.error(new Error('connection lost'));}}),{status:200})],
    ['409',async()=>Response.json({error:'version conflict'},{status:409})],
  ] as [string,typeof fetch][]){
    let attempts=0;
    const client=new DocumentClient('https://expense.example/agent/tools/','delegated-token',async(...args)=>{attempts++;return fetchFn(...args);});
    const tools=expensePilotTools(client);
    let turn=0;
    const model={invoke:async(messages:any[])=>{
      turn++;
      if(turn===1)return new AIMessage({content:'',tool_calls:[{name:'create_transaction',id:'c1',args:{type:'EXPENSE',amount:120,description:'Lunch',occurredAt:'2026-12-07T13:00:00+05:30'}}]});
      return new AIMessage(String(messages.at(-1).content));
    }};
    const graph=buildAgent({model,tools,writes:expensePilotWriteTools,prompt:expensePilotPrompt,checkpointer:new MemorySaver(),unknownOutcomeMessage:expensePilotUnknownOutcome});
    const config={configurable:{thread_id:'t-'+label}};
    await graph.invoke({messages:[new HumanMessage('add lunch 120')]},config);
    const result=await graph.invoke(new Command({resume:{approved:true}}),config);
    const toolResult=JSON.parse(String(result.messages.find((m:any)=>m.getType?.()==='tool')!.content));
    assert.equal(attempts,1,label+': writes are never retried automatically');
    if(label==='409')assert.equal(toolResult.error,'tool_failed',label);
    else{assert.equal(toolResult.error,'outcome_unknown',label);assert.match(toolResult.message,/search_transactions/,label);}
  }
});

test('every finance read tool uses a fixed owned API operation and validated input',async()=>{
  const calls:{url:string,method?:string}[]=[];
  const client=new DocumentClient('https://expense.example/agent/tools/','token',async(url,init)=>{calls.push({url:String(url),method:init?.method});return Response.json({ok:true});});
  const tools=expensePilotTools(client),run=(name:string,input:Record<string,unknown>)=>tools.find(t=>t.name===name)!.invoke(input);
  assert.deepEqual(tools.map(t=>t.name).sort(),['create_transaction','delete_transaction','get_finance_options','get_spending_summary','get_transaction','search_transactions','update_transaction']);
  assert.deepEqual([...expensePilotWriteTools].sort(),['create_transaction','delete_transaction','update_transaction']);
  await run('get_finance_options',{});await run('get_transaction',{id:'tx-1'});
  await run('get_spending_summary',{fromDate:'2026-12-01',toDate:'2026-12-31',categoryId:'cat-1'});
  assert.deepEqual(calls.map(c=>new URL(c.url).pathname+new URL(c.url).search),[
    '/agent/tools/bootstrap','/agent/tools/transactions/tx-1','/agent/tools/summary?fromDate=2026-12-01&toDate=2026-12-31&categoryId=cat-1']);
  await assert.rejects(run('get_finance_options',{ownerId:'victim'}));
  await assert.rejects(run('get_spending_summary',{fromDate:'2026-12-01'}));
  await assert.rejects(run('get_transaction',{id:'../x'}));
  assert.equal(calls.length,3);
});

test('re-proposing a write whose outcome was unknown reuses its operation ID so the service can dedupe it',async()=>{
  const { MemorySaver }=await import('@langchain/langgraph');
  const seen:string[]=[];let fail=true;
  const client=new DocumentClient('https://expense.example/agent/tools/','token',async(_url,init)=>{
    seen.push(JSON.parse(String(init?.body)).operationId);
    return fail?new Response('bad gateway',{status:502}):Response.json({id:'tx-1',version:1});
  });
  const proposal={type:'EXPENSE',amount:80,description:'Tea',occurredAt:'2026-12-07T16:00:00+05:30'};
  let turn=0;
  const model={invoke:async()=>{turn++;
    if(turn===1||turn===3)return new AIMessage({content:'',tool_calls:[{name:'create_transaction',id:'c'+turn,args:proposal}]});
    return new AIMessage('ok');}};
  const graph=buildAgent({model,tools:expensePilotTools(client),writes:expensePilotWriteTools,prompt:expensePilotPrompt,checkpointer:new MemorySaver()});
  const config={configurable:{thread_id:'finance-retry'}};
  await graph.invoke({messages:[new HumanMessage('add tea 80')]},config);
  await graph.invoke(new Command({resume:{approved:true}}),config);
  fail=false;
  await graph.invoke({messages:[new HumanMessage('add tea 80 again')]},config);
  await graph.invoke(new Command({resume:{approved:true}}),config);
  assert.equal(seen.length,2);
  assert.equal(seen[0],seen[1],'the retried proposal must reuse the unknown write operation ID');
});
