import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { ConversationStore } from '../src/platform/store.js';
import { createApp } from '../src/platform/app.js';
import { buildAgent } from '../src/platform/graph.js';

test('chat evidence lists source documents and the source proxy streams only the caller\'s document',async()=>{
  const alice='a'.repeat(40),bob='b'.repeat(40),doc=randomUUID(),seen:string[]=[];
  // Synthetic document service: only alice's token may read the source.
  const documents=express();
  documents.get('/api/v1/documents/:id/source',(req,res)=>{
    seen.push(String(req.get('authorization')));
    if(req.get('authorization')!==`Bearer ${alice}`||req.params.id!==doc){res.status(404).json({error:'document not found'});return;}
    res.attachment('synthetic.png');res.type('image/png').send(Buffer.from('synthetic PNG payload'));
  });
  const documentServer=documents.listen(0,'127.0.0.1');await once(documentServer,'listening');
  const da=documentServer.address();if(!da||typeof da==='string')throw new Error('no document server');
  const documentApiUrl=`http://127.0.0.1:${da.port}/api/v1/`;

  const db=new PGlite(),store=new ConversationStore(db);await store.setup();
  const search=tool(async()=>JSON.stringify({records:[{id:randomUUID(),document_id:doc,medicines:[{name:'Example'}]}],ignored:{documentId:'not-a-uuid'}}),
    {name:'search_prescriptions',description:'search',schema:z.object({}).strict()});
  const model={invoke:async(messages:BaseMessage[])=>messages.at(-1)!._getType()==='human'
    ?new AIMessage({content:'',tool_calls:[{id:'search-1',name:'search_prescriptions',args:{}}]})
    :new AIMessage('Found Example in '+doc)};
  const checkpointer=new MemorySaver();
  const app=createApp({tokens:{[alice]:'alice',[bob]:'bob'},store,documentApiUrl,
    graphFactory:()=>buildAgent({model,tools:[search],writes:new Set(),prompt:'test',checkpointer})});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();if(!address||typeof address==='string')throw new Error('no server');const base=`http://127.0.0.1:${address.port}`;
  const request=(path:string,method='GET',body?:unknown,token=alice)=>fetch(base+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:body===undefined?undefined:JSON.stringify(body)});
  try{
    const conversation=await (await request('/chat/conversations','POST',{agent:'medical'})).json();
    const result=await (await request('/chat/messages','POST',{requestId:randomUUID(),conversationId:conversation.id,text:'Find Example'})).json();
    assert.deepEqual(result.sources,[doc]);

    const source=await request(`/chat/documents/${doc}/source`);
    assert.equal(source.status,200);assert.equal(source.headers.get('content-type'),'image/png');
    assert.equal(source.headers.get('x-content-type-options'),'nosniff');assert.match(String(source.headers.get('content-disposition')),/synthetic\.png/);
    assert.equal(await source.text(),'synthetic PNG payload');
    // The user's own credential is forwarded, so another owner gets the document service's 404.
    assert.equal((await request(`/chat/documents/${doc}/source`,'GET',undefined,bob)).status,404);
    assert.deepEqual(seen,[`Bearer ${alice}`,`Bearer ${bob}`]);
    assert.equal((await request('/chat/documents/../source')).status,404);
    assert.equal((await request('/chat/documents/not-a-uuid/source')).status,400);
    assert.equal(seen.length,2);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));await new Promise<void>(resolve=>documentServer.close(()=>resolve()));await db.close();
  }
});
