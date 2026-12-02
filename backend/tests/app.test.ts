import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { ConversationStore } from '../src/platform/store.js';
import { createApp } from '../src/platform/app.js';
import { buildAgent } from '../src/platform/graph.js';
test('authenticated conversation API owns history, binds approvals and deduplicates request retries',async()=>{
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();
  let writes=0,invocations=0;const alice='a'.repeat(40),bob='b'.repeat(40),checkpoint=new MemorySaver();
  const save=tool(async()=>{writes++;return 'saved';},{name:'save',description:'save',schema:z.object({documentId:z.string(),value:z.string()}).strict()});
  const model={invoke:async()=>++invocations===1?new AIMessage({content:'',tool_calls:[{id:'proposal-1',name:'save',args:{documentId:'doc-1',value:'draft'}}]}):new AIMessage('Saved documented source doc-1')};
  const app=createApp({tokens:{[alice]:'alice',[bob]:'bob'},store,documentApiUrl:'http://localhost/api/v1/',graphFactory:()=>buildAgent({model,tools:[save],writes:new Set(['save']),prompt:'test',checkpointer:checkpoint})});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const address=server.address();if(!address||typeof address==='string')throw new Error('no server');const base=`http://127.0.0.1:${address.port}`;
  const request=(path:string,method='GET',body?:unknown,token:string|null=alice)=>fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  try{
    assert.equal((await request('/chat/conversations','GET',undefined,null)).status,401);
    const created=await request('/chat/conversations','POST',{agent:'medical'});assert.equal(created.status,201);const conversation=await created.json();
    assert.equal((await request(`/chat/conversations/${conversation.id}/messages`,'GET',undefined,bob)).status,404);
    const message={requestId:randomUUID(),conversationId:conversation.id,text:'Save synthetic record'};
    const paused=await (await request('/chat/messages','POST',message)).json();assert.equal(paused.status,'awaiting_approval');assert.equal(writes,0);assert.equal(paused.pending[0].callId,'proposal-1');
    assert.deepEqual(await (await request('/chat/messages','POST',message)).json(),paused);assert.equal(invocations,1);
    assert.equal((await request('/chat/messages','POST',{...message,text:'changed'})).status,409);
    const approval={requestId:randomUUID(),callId:'proposal-1',approved:true,args:{documentId:'doc-1',value:'reviewed'}};
    assert.equal((await request(`/chat/approvals/${conversation.id}`,'POST',approval,bob)).status,404);
    assert.equal((await request(`/chat/approvals/${conversation.id}`,'POST',{...approval,args:{...approval.args,documentId:'different'}})).status,400);
    const saved=await (await request(`/chat/approvals/${conversation.id}`,'POST',approval)).json();assert.equal(saved.status,'completed');assert.equal(writes,1);
    assert.deepEqual(await (await request(`/chat/approvals/${conversation.id}`,'POST',approval)).json(),saved);assert.equal(writes,1);
    assert.equal((await request(`/chat/approvals/${conversation.id}`,'POST',{...approval,requestId:randomUUID()})).status,409);
    assert.equal((await (await request('/chat/conversations','GET',undefined,bob)).json()).length,0);
    assert.equal(await store.claim('alice',conversation.id),true);assert.equal(await store.claim('alice',conversation.id),false);await store.release('alice',conversation.id);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});

test('SSE chat returns progress and a persisted final result',async()=>{
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();const token='t'.repeat(40),checkpoint=new MemorySaver();
  const app=createApp({tokens:{[token]:'owner'},store,documentApiUrl:'http://localhost/api/v1/',graphFactory:()=>buildAgent({model:{invoke:async()=>new AIMessage('Documented answer')},tools:[],writes:new Set(),prompt:'test',checkpointer:checkpoint})});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const address=server.address();if(!address||typeof address==='string')throw new Error();const base=`http://127.0.0.1:${address.port}`;
  try{
    const conversation=await store.create('owner','medical');
    const response=await fetch(base+'/chat/messages',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'text/event-stream'},body:JSON.stringify({conversationId:conversation.id,requestId:randomUUID(),text:'Search records'})});
    assert.equal(response.status,200);assert.match(response.headers.get('content-type')||'',/text\/event-stream/);
    const events=await response.text();assert.match(events,/event: status/);assert.match(events,/event: result/);assert.match(events,/Documented answer/);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
});
