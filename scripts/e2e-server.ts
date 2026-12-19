// Browser end-to-end test server: the real agent API (createApp + buildAgent + medical tools and prompt) on 127.0.0.1:3001
// and the real document platform API and worker in-process on 127.0.0.1:3101, both on fresh PGlite databases.
// Only the outside services are synthetic: OCR, the platform's LLM extraction, embeddings and the chat model,
// which is a deterministic scripted model that picks tools from the conversation and streams its answers.
// Run: DOCUMENT_PLATFORM_PATH=../ai-document-intelligence-platform node --import tsx scripts/e2e-server.ts
// Test-only routes under /__test (token required): POST /__test/reset, GET /__test/prescriptions, GET /__test/tools.
process.env.LANGSMITH_TRACING='false';process.env.LANGCHAIN_TRACING_V2='false';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { MemorySaver } from '@langchain/langgraph';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { createApp } from '../backend/src/platform/app.js';
import { ConversationStore } from '../backend/src/platform/store.js';
import { DocumentClient } from '../backend/src/platform/client.js';
import { buildAgent } from '../backend/src/platform/graph.js';
import { medicalTools, writeTools, prepareMedicalArgs } from '../backend/src/agents/medical/tools.js';
import { medicalPrompt } from '../backend/src/agents/medical/prompt.js';

const E2E_TOKEN='e2e-browser-token-0123456789abcdef0123456789';
const root=process.env.DOCUMENT_PLATFORM_PATH;
if(!root)throw new Error('DOCUMENT_PLATFORM_PATH must point to an ai-document-intelligence-platform checkout');
const port=Number(process.env.PORT||3001),documentPort=Number(process.env.E2E_DOCUMENT_PORT||3101);
// A real model takes a moment per call and streams word by word; both make every progress state visible in the UI.
const modelLatency=Number(process.env.E2E_MODEL_LATENCY_MS??150),tokenDelay=Number(process.env.E2E_TOKEN_DELAY_MS??30);
const tokens={[E2E_TOKEN]:'e2e-user'};

// What the synthetic OCR service "reads" from any upload: the lines drawn in scripts/fixtures/synthetic-prescription.png.
const OCR_TEXT=['SYNTHETIC TEST PRESCRIPTION - NOT A REAL PATIENT','Clinic: Example Test Clinic','Doctor: Dr Synthetic Example','Date: 2026-12-01',
  'Patient: Test Patient','Rx','1. Amlodipine 5 mg tablet','   Once daily for 30 days','2. Paracetamol 500 mg tablet','   Twice daily after food for 5 days'].join('\n');
// Synthetic LLM extraction: medicine names and doses are read from the numbered lines. The frequency line is left
// unread on purpose (like an uncertain model would), so the review card shows empty fields for the user to complete.
function extractDraft(text:string){
  const medicines=[...text.matchAll(/^\d+\.\s+(\S+)(?:\s+(\d+\s*mg))?/gm)].map(m=>({name:m[1],dosage:m[2]??null,frequency:null,duration:null,instructions:null}));
  return {prescriptionDate:text.match(/^Date:\s*(\d{4}-\d{2}-\d{2})/m)?.[1]??null,doctorName:text.match(/^Doctor:\s*(.+)$/m)?.[1]?.trim()??null,
    diagnosis:null,notes:null,medicines,uncertainFields:['frequency','duration']};
}
const terms=['amlodipine','paracetamol','metformin','blood','pressure','daily'];
const embed=async(texts:string[])=>texts.map(text=>[1,...terms.map(term=>text.toLowerCase().includes(term)?1:0)]);

// ---- document platform (production code from DOCUMENT_PLATFORM_PATH) ----
const { createApp: createDocuments } = await import(pathToFileURL(join(root,'apps/api/src/app.js')).href);
const { processDocument } = await import(pathToFileURL(join(root,'apps/worker/src/process.js')).href);
const records=new PGlite(),agentDb=new PGlite(),uploadDir=await mkdtemp(join(tmpdir(),'agent-e2e-documents-'));
await records.exec(`CREATE TABLE documents(id UUID PRIMARY KEY,original_name TEXT NOT NULL,file_path TEXT NOT NULL,status TEXT NOT NULL,ocr_text TEXT,result JSONB,error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
for(const name of (await readdir(join(root,'apps/api/migrations'))).sort())if(name.endsWith('.sql'))await records.exec(await readFile(join(root,'apps/api/migrations',name),'utf8'));
const workerFetch=async(url:string)=>url.endsWith('/ocr')?Response.json({text:OCR_TEXT}):Response.json({documentType:'prescription'});
const documents=createDocuments({pool:records,uploadDir,apiTokens:tokens,llmUrl:'http://synthetic-llm',
  embeddingProvider:{model:'synthetic-embedding',embed},
  fetchFn:async(_url:string,init:RequestInit)=>Response.json({provider:'synthetic-test',draft:extractDraft(JSON.parse(String(init.body)).text)}),
  // Like the real queue, processing runs after the upload response, so the UI polls the document status.
  queue:{add:async(_name:string,job:{documentId:string,filePath:string})=>{setTimeout(()=>processDocument(job,{pool:records,ocrUrl:'http://synthetic-ocr',llmUrl:'http://synthetic-llm',fetchFn:workerFetch}).catch(()=>{}),400);}},
});
const documentServer=documents.listen(documentPort,'127.0.0.1');await once(documentServer,'listening');
const documentUrl=`http://127.0.0.1:${documentPort}/api/v1/`;

// ---- scripted chat model ----
type Step={text:string}|{call:{name:string,args:Record<string,unknown>},preamble?:string};
const toolLog:string[]=[];
const parse=(content:unknown)=>{try{return JSON.parse(String(content));}catch{return undefined;}};
// The trigger for the provider failure test: the same error shape LangChain's OpenAI client raises for a used-up daily quota.
const rateLimit=()=>Object.assign(new Error('Rate limit exceeded: free-models-per-day'),{status:429,lc_error_code:'MODEL_RATE_LIMIT'});
function intentOf(text:string){
  let m;
  if((m=/change the dosage of (.+?) to (.+?)\.?$/i.exec(text)))return {kind:'update' as const,medicine:m[1].trim(),dosage:m[2].trim()};
  if((m=/delete (?:my |the )?(.+?) (?:prescription|record)/i.exec(text)))return {kind:'delete' as const,medicine:m[1].trim()};
  if(/compare/i.test(text))return {kind:'compare' as const};
  if((m=/\b(?:find|search(?: for)?)\b(?: my)?(?: (\w+))?/i.exec(text)))return {kind:'find' as const,medicine:m[1]&&!/^(recent|records?|prescriptions?|documents?)$/i.test(m[1])?m[1]:undefined,query:text};
  return {kind:'chat' as const};
}
// Chooses the next step from the conversation like a tool-calling model: the last user request gives the intent,
// the last tool result decides what to do next.
function decide(messages:BaseMessage[]):Step{
  const last=messages.at(-1)!,request=String([...messages].reverse().find(m=>m._getType()==='human')?.content??''),intent=intentOf(request);
  if(last._getType()==='human'){
    if(/simulate a provider limit/i.test(request))throw rateLimit();
    const upload=/Extract the uploaded document ([0-9a-f-]{36})/i.exec(request);
    if(upload)return {call:{name:'extract_document',args:{documentId:upload[1]}}};
    if(intent.kind==='update'||intent.kind==='delete')return {call:{name:'search_prescriptions',args:{medicine:intent.medicine}}};
    if(intent.kind==='compare')return {call:{name:'search_prescriptions',args:{limit:2}}};
    if(intent.kind==='find')return {preamble:'Let me look through your saved records.',call:{name:'search_prescriptions',args:intent.medicine?{medicine:intent.medicine}:{}}};
    return {text:'I can read an uploaded prescription, find, compare, correct or delete your documented records.'};
  }
  const result=parse(last.content),name=(last as {name?:string}).name;
  if(result?.status==='rejected')return {text:'Understood. I left the record unchanged.'};
  if(result?.error)return {text:`That did not complete: ${result.message||result.error}`};
  switch(name){
    case 'extract_document':return result?.draft?{call:{name:'create_prescription',args:result.draft}}:{text:'No medicines could be read from this document.'};
    case 'create_prescription':return {call:{name:'index_document',args:{documentId:result.document_id}}};
    case 'index_document':return {text:`Saved your reviewed prescription and indexed ${result.chunks} section(s) of document ${result.documentId} for search.`};
    case 'search_prescriptions':{
      const found=result?.records??[];
      if(intent.kind==='compare')return found.length<2?{text:'You need two saved prescriptions to compare.'}:{call:{name:'compare_prescriptions',args:{ids:[found[1].id,found[0].id]}}};
      if(intent.kind==='find'&&(found.length||!intent.medicine))return {call:{name:'semantic_search',args:{query:intent.query,mode:'hybrid',limit:3}}};
      if(!found.length)return {text:`I found no saved prescription with ${'medicine' in intent?intent.medicine:'that medicine'}.`};
      if(intent.kind==='delete')return {call:{name:'delete_prescription',args:{id:found[0].id,version:found[0].version}}};
      return {call:{name:'get_prescription',args:{id:found[0].id}}};
    }
    case 'get_prescription':{
      if(intent.kind!=='update')return {text:'Here is the record.'};
      const medicines=result.medicines.map((m:{name:string})=>m.name.toLowerCase()===intent.medicine.toLowerCase()?{...m,dosage:intent.dosage}:m);
      return {call:{name:'update_prescription',args:{id:result.id,version:result.version,medicines}}};
    }
    case 'update_prescription':{
      const changed=result.medicines.find((m:{name:string})=>'medicine' in intent&&m.name.toLowerCase()===intent.medicine?.toLowerCase());
      return {text:`Updated ${changed?.name??'the record'} to ${changed?.dosage??'the reviewed value'} in prescription ${result.id} (version ${result.version}).`};
    }
    case 'delete_prescription':return result?.status==='deleted'?{text:`Deleted prescription ${result.id}.`}:{text:'I could not confirm that the record was deleted.'};
    case 'compare_prescriptions':{
      const describe=(m:{name:string,dosage:string|null})=>m.dosage?`${m.name} ${m.dosage}`:m.name;
      const lines=[...result.changed.map((c:any)=>`Changed: ${c.after.name} dosage ${c.before.dosage??'not documented'} → ${c.after.dosage??'not documented'}`),
        ...result.added.map((m:any)=>`Added: ${describe(m)}`),...result.removed.map((m:any)=>`Removed: ${describe(m)}`)];
      return {text:`Documented differences between your two prescriptions:\n${lines.join('\n')||'No differences.'}\n${result.note}`};
    }
    case 'semantic_search':{
      const hit=result?.results?.[0];
      if(!hit)return {text:'I found no indexed evidence for that in your documents.'};
      const line=String(hit.text).split('\n').find(l=>/\d+\.\s/.test(l))?.trim()??String(hit.text).slice(0,80);
      return {text:`Your saved documents mention "${line}" (source document ${hit.source.documentId}, section ${hit.source.chunkIndex}). This is documented information only, not treatment advice.`};
    }
    default:return {text:'I could not complete that request.'};
  }
}
class ScriptedChatModel extends BaseChatModel {
  _llmType(){return 'scripted-e2e';}
  async *_streamResponseChunks(messages:BaseMessage[],_options:this['ParsedCallOptions'],runManager?:CallbackManagerForLLMRun):AsyncGenerator<ChatGenerationChunk>{
    if(modelLatency)await sleep(modelLatency);
    const step=decide(messages);
    const text='text' in step?step.text:step.preamble??'';
    // Answers arrive word by word, like a real provider stream.
    for(const piece of text.match(/\S+\s*/g)??[]){
      if(tokenDelay)await sleep(tokenDelay);
      const chunk=new ChatGenerationChunk({text:piece,message:new AIMessageChunk({content:piece})});
      yield chunk;await runManager?.handleLLMNewToken(piece,undefined,undefined,undefined,undefined,{chunk});
    }
    if('call' in step){
      toolLog.push(step.call.name);
      const message=new AIMessageChunk({content:'',tool_call_chunks:[{type:'tool_call_chunk',id:randomUUID(),name:step.call.name,args:JSON.stringify(step.call.args),index:0}]});
      yield new ChatGenerationChunk({text:'',message});
    }
  }
  async _generate(messages:BaseMessage[],options:this['ParsedCallOptions'],runManager?:CallbackManagerForLLMRun):Promise<ChatResult>{
    let all:ChatGenerationChunk|undefined;
    for await(const chunk of this._streamResponseChunks(messages,options,runManager))all=all?all.concat(chunk):chunk;
    return {generations:[{text:all?.text??'',message:all?.message??new AIMessageChunk('')}]};
  }
}

// ---- agent API (production code) ----
const store=new ConversationStore(agentDb,fileURLToPath(new URL('../drizzle',import.meta.url)));await store.setup();
let checkpointer=new MemorySaver();
const model=new ScriptedChatModel({});
const agentApp=createApp({tokens,store,documentApiUrl:documentUrl,graphFactory:token=>buildAgent({model,tools:medicalTools(new DocumentClient(documentUrl,token)),
  writes:writeTools,prepareArgs:prepareMedicalArgs,prompt:medicalPrompt+'\nCurrent time: 2026-12-18T09:00:00.000Z; user timezone: Asia/Kolkata.',checkpointer:checkpointer})});
const app=express();
const testOnly:express.RequestHandler=(req,res,next)=>req.get('authorization')===`Bearer ${E2E_TOKEN}`?next():void res.status(401).json({error:'authentication required'});
app.use('/__test',testOnly);
// Wipes both databases and the checkpoints so every test starts from an empty workspace.
app.post('/__test/reset',async(_req,res)=>{
  await records.exec('TRUNCATE document_chunks, medical_audit_logs, prescriptions, documents CASCADE');
  await agentDb.exec('TRUNCATE agent_run_metrics, agent_requests, agent_conversations CASCADE');
  checkpointer=new MemorySaver();toolLog.length=0;
  for(const name of await readdir(uploadDir))await rm(join(uploadDir,name),{force:true,recursive:true});
  res.json({ok:true});
});
// Read-only views of the document platform database, including soft-deleted rows the API no longer returns.
app.get('/__test/prescriptions',async(_req,res)=>res.json((await records.query(`SELECT id,document_id,doctor_name,prescription_date::text AS prescription_date,
  medicines,verification_status,version,deleted_at FROM prescriptions ORDER BY created_at`)).rows));
app.get('/__test/tools',(_req,res)=>res.json(toolLog));
app.use(agentApp);
const server=app.listen(port,'127.0.0.1');await once(server,'listening');
console.log(`E2E agent API on http://127.0.0.1:${port}, document platform on ${documentUrl}`);
for(const signal of ['SIGTERM','SIGINT'] as const)process.on(signal,()=>{server.close();documentServer.close();void rm(uploadDir,{recursive:true,force:true}).finally(()=>process.exit(0));});
