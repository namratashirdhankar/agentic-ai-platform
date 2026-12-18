import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { ConversationStore } from '../src/platform/store.js';
import { createApp, type GraphFactory } from '../src/platform/app.js';
import { buildAgent } from '../src/platform/graph.js';

const parse=(body:string)=>body.trim().split('\n\n').map(block=>({
  event:block.match(/^event: (.+)$/m)?.[1],data:JSON.parse(block.match(/^data: (.+)$/m)?.[1]||'null'),
}));

async function serve(graphFactory:GraphFactory,fn:(send:(text:string,stream?:boolean)=>Promise<Response>,store:ConversationStore)=>Promise<void>){
  const db=new PGlite(),store=new ConversationStore(db);await store.setup();const token='t'.repeat(40);
  const app=createApp({tokens:{[token]:'owner'},store,documentApiUrl:'http://localhost/api/v1/',graphFactory});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();if(!a||typeof a==='string')throw new Error();
  const conversation=await store.create('owner','medical');
  const send=(text:string,stream=true)=>fetch(`http://127.0.0.1:${a.port}/chat/messages`,{method:'POST',
    headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...(stream?{accept:'text/event-stream'}:{})},
    body:JSON.stringify({conversationId:conversation.id,requestId:randomUUID(),text})});
  try{await fn(send,store);}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.close();}
}

test('SSE streams answer tokens, step status and a final result equal to the persisted view',async()=>{
  const model=new FakeListChatModel({responses:['Documented answer from your records']});
  await serve(()=>buildAgent({model,tools:[],writes:new Set(),prompt:'test',checkpointer:new MemorySaver()}),async send=>{
    const response=await send('Search records');
    assert.equal(response.status,200);assert.match(String(response.headers.get('content-type')),/text\/event-stream/);
    const events=parse(await response.text());
    assert.deepEqual(events[0],{event:'status',data:{status:'running'}});
    const tokens=events.filter(e=>e.event==='token').map(e=>e.data.text);
    assert.ok(tokens.length>1,'answer arrives in several chunks');assert.equal(tokens.join(''),'Documented answer from your records');
    assert.ok(events.some(e=>e.event==='status'&&e.data.node==='agent'));
    const result=events.at(-1)!;assert.equal(result.event,'result');
    assert.equal(result.data.messages.at(-1).content,'Documented answer from your records');assert.equal(result.data.status,'completed');
  });
});

test('SSE never streams tool results or tool-call arguments, and names the tool being run',async()=>{
  const lookup=tool(async()=>JSON.stringify({records:[{note:'PRIVATE TOOL OUTPUT'}]}),{name:'search_prescriptions',description:'search',schema:z.object({medicine:z.string()}).strict()});
  const model={invoke:async(messages:BaseMessage[])=>messages.at(-1)!._getType()==='human'
    ?new AIMessage({content:'',tool_calls:[{id:'c1',name:'search_prescriptions',args:{medicine:'SECRET ARG'}}]})
    :new AIMessage('Summary')};
  await serve(()=>buildAgent({model,tools:[lookup],writes:new Set(),prompt:'test',checkpointer:new MemorySaver()}),async send=>{
    const events=parse(await (await send('Find')).text());
    const streamed=JSON.stringify(events.filter(e=>e.event!=='result'));
    assert.ok(!streamed.includes('PRIVATE TOOL OUTPUT'));assert.ok(!streamed.includes('SECRET ARG'));
    assert.ok(events.some(e=>e.event==='status'&&e.data.node==='execute'&&e.data.tool==='search_prescriptions'));
    assert.equal(events.at(-1)!.data.messages.at(-1).content,'Summary');
  });
});

test('without the SSE accept header the same request returns plain JSON',async()=>{
  const model=new FakeListChatModel({responses:['Plain answer']});
  await serve(()=>buildAgent({model,tools:[],writes:new Set(),prompt:'test',checkpointer:new MemorySaver()}),async send=>{
    const response=await send('Search',false);assert.match(String(response.headers.get('content-type')),/application\/json/);
    assert.equal((await response.json()).messages.at(-1).content,'Plain answer');
  });
});
