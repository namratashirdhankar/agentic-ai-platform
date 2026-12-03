import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile,readdir,mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createApp } from '../src/platform/app.js';
import { ConversationStore } from '../src/platform/store.js';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools,writeTools } from '../src/agents/medical/tools.js';
import { medicalPrompt } from '../src/agents/medical/prompt.js';
import { buildAgent } from '../src/platform/graph.js';
test('cross-service upload, OCR worker, extract, review, save, search and source download', {skip:!process.env.DOCUMENT_PLATFORM_PATH},async()=>{
  const root=process.env.DOCUMENT_PLATFORM_PATH!;
  const {createApp:createDocuments}=await import(pathToFileURL(join(root,'apps/api/src/app.js')).href);
  const {processDocument}=await import(pathToFileURL(join(root,'apps/worker/src/process.js')).href);
  const records=new PGlite(),agentDb=new PGlite(),uploadDir=await mkdtemp(join(tmpdir(),'agent-e2e-'));
  await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for(const name of (await readdir(join(root,'apps/api/migrations'))).sort())if(name.endsWith('.sql'))await records.exec(await readFile(join(root,'apps/api/migrations',name),'utf8'));
  const token='s'.repeat(40),other='o'.repeat(40);
  const draft={prescriptionDate:'2026-12-01',doctorName:'Dr Synthetic',diagnosis:null,notes:null,medicines:[{name:'Example medicine',dosage:null,frequency:null,duration:null,instructions:null}]};
  const documents=createDocuments({pool:records,uploadDir,apiTokens:{[token]:'alice',[other]:'bob'},
    fetchFn:async()=>Response.json({provider:'synthetic-test',draft:{...draft,uncertainFields:['dosage']}}),
    queue:{add:async(_name:string,job:any)=>processDocument(job,{pool:records,ocrUrl:'http://test-ocr',llmUrl:'http://test-llm',fetchFn:async(url:string)=>url.endsWith('/ocr')?Response.json({text:'Doctor: Dr Synthetic\nDate: 2026-12-01\nMedicine: Example medicine'}):Response.json({documentType:'generic'})})}});
  const documentServer=documents.listen(0,'127.0.0.1');await once(documentServer,'listening');const da=documentServer.address();if(!da||typeof da==='string')throw new Error();const documentUrl=`http://127.0.0.1:${da.port}/api/v1/`;
  const store=new ConversationStore(agentDb);await store.setup();const checkpoint=new MemorySaver();
  const model={invoke:async(messages:BaseMessage[])=>{
    const last=messages.at(-1)!;const human=[...messages].reverse().find(m=>m._getType()==='human')!;
    if(last._getType()==='human'){
      const search=String(last.content).startsWith('Find');
      return new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:search?'search_prescriptions':'extract_document',args:search?{medicine:'Example'}:{documentId:String(human.content).match(/[0-9a-f-]{36}/)![0]}}]});
    }
    if(last.name==='extract_document')return new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'create_prescription',args:JSON.parse(String(last.content)).draft}]});
    if(last.name==='create_prescription')return new AIMessage('Saved documented source '+JSON.parse(String(last.content)).document_id);
    return new AIMessage('Documented search result: '+JSON.parse(String(last.content)).records[0].medicines[0].name);
  }};
  const app=createApp({tokens:{[token]:'alice',[other]:'bob'},store,documentApiUrl:documentUrl,graphFactory:(credential)=>buildAgent({model,tools:medicalTools(new DocumentClient(documentUrl,credential)),writes:writeTools,prompt:medicalPrompt,checkpointer:checkpoint})});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw new Error();const base=`http://127.0.0.1:${address.port}`;
  const request=(path:string,method='GET',body?:any,credential=token)=>fetch(base+path,{method,headers:{authorization:`Bearer ${credential}`,...(body instanceof FormData?{}:{'content-type':'application/json'})},body:body===undefined?undefined:body instanceof FormData?body:JSON.stringify(body)});
  try{
    const form=new FormData();form.append('file',new Blob(['synthetic PNG test payload'],{type:'image/png'}),'synthetic.png');
    const uploaded=await request('/chat/documents','POST',form);assert.equal(uploaded.status,202);const doc=await uploaded.json();
    assert.equal((await (await request('/chat/documents/'+doc.id)).json()).status,'completed');
    const conversation=await (await request('/chat/conversations','POST',{agent:'medical'})).json();
    const proposal=await (await request('/chat/messages','POST',{conversationId:conversation.id,requestId:randomUUID(),text:'Save document '+doc.id})).json();
    assert.equal(proposal.status,'awaiting_approval');assert.equal((await records.query('SELECT * FROM prescriptions')).rows.length,0);
    const pending=proposal.pending[0];assert.equal(pending.tool,'create_prescription');assert.equal(pending.args.medicines[0].dosage,null);
    const approval={requestId:randomUUID(),callId:pending.callId,approved:true,args:{...pending.args,verificationStatus:'verified'}};
    assert.equal((await request('/chat/approvals/'+conversation.id,'POST',approval,other)).status,404);
    const saved=await (await request('/chat/approvals/'+conversation.id,'POST',approval)).json();assert.equal(saved.status,'completed');assert.equal((await records.query('SELECT * FROM prescriptions')).rows.length,1);
    const found=await (await request('/chat/messages','POST',{conversationId:conversation.id,requestId:randomUUID(),text:'Find Example medicine'})).json();
    assert.match(found.messages.at(-1).content,/Example medicine/);assert.ok(found.sources.includes(doc.id));
    const source=await request('/chat/documents/'+doc.id+'/source');assert.equal(source.status,200);assert.equal(await source.text(),'synthetic PNG test payload');
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await new Promise<void>(resolve=>documentServer.close(()=>resolve()));await records.close();await agentDb.close();await rm(uploadDir,{recursive:true,force:true});}
});
