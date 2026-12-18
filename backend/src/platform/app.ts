import express from 'express';
import { Readable } from 'node:stream';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { HumanMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { authenticate } from './auth.js';
import { DocumentClient, ApiError } from './client.js';
import { ConversationStore } from './store.js';
import { buildAgent } from './graph.js';
import type { Telemetry } from './telemetry.js';
type Graph=ReturnType<typeof buildAgent>;
const id=z.string().uuid();
export type GraphFactory=(token:string,agent:string)=>Graph;
// Errors from the model provider (rate limits, quota, bad key, unknown model) carry an HTTP status from the provider's client.
// They are reported as actionable 502/503/504 responses instead of a bare 500. The provider's message is never echoed.
const busy='The AI model is busy right now. Try again in a minute.';
const usedUp='The AI model provider\'s usage limit for this key is used up. Add credits or try again later.';
const rejectedKey='The AI model provider rejected the API key or its credit limit. Check the provider key and its limit.';
// Class names of model client errors raised before any HTTP status exists (OpenAI SDK, Google Generative AI SDK).
const modelClientError=(error:object)=>{
  for(let p=Object.getPrototypeOf(error);p&&p!==Object.prototype;p=Object.getPrototypeOf(p)){
    const name=p.constructor?.name;
    if(typeof name==='string'&&(/^APIConnection(Timeout)?Error$/.test(name)||name.startsWith('GoogleGenerativeAI')))return name;
  }
  return '';
};
export function modelFailure(error:unknown):{status:number,error:string}|null{
  if(!error||typeof error!=='object'||error instanceof ApiError||error instanceof z.ZodError||'expose' in error)return null;
  const e=error as {status?:unknown,lc_error_code?:unknown,message?:unknown,name?:unknown};
  const code=typeof e.lc_error_code==='string'?e.lc_error_code:'',status=typeof e.status==='number'?e.status:0;
  const message=typeof e.message==='string'?e.message:'',name=typeof e.name==='string'?e.name:'',client=modelClientError(error);
  // The 120 s request signal. The run stopped at a step boundary; nothing after it ran.
  if(typeof DOMException!=='undefined'&&error instanceof DOMException&&name==='TimeoutError')
    return {status:504,error:'The request took too long. Try a narrower question.'};
  // Model client timeouts: LangChain rethrows the OpenAI SDK's timeout as a plain Error named TimeoutError.
  if(!status&&(client==='APIConnectionTimeoutError'||(name==='TimeoutError'&&/timed out/i.test(message))))
    return {status:504,error:'The AI model did not respond in time. Try again shortly.'};
  if(!status&&(client==='APIConnectionError'||(client.startsWith('GoogleGenerativeAI')&&/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|network/i.test(message))))
    return {status:502,error:'Could not reach the AI model provider. Check the network and the provider URL.'};
  if(!code.startsWith('MODEL_')&&!status)return null;
  if(code==='MODEL_RATE_LIMIT'||status===429){
    // A daily limit is used up; a per-minute or per-second limit (Gemini says so in the message or its RetryInfo) clears soon.
    if(/per[-_ ]?day|daily/i.test(message))return {status:503,error:usedUp};
    if(/per[-_ ]?(minute|second)|per[-_ ]?(min|sec)\b|requests per|retry in|RetryInfo/i.test(message))return {status:503,error:busy};
    return {status:503,error:/quota|credits?\b|insufficient_quota|billing/i.test(message)?usedUp:busy};
  }
  if(code==='MODEL_AUTHENTICATION'||status===401||status===403)return {status:502,error:rejectedKey};
  if(status===400&&/API key not valid|API_KEY_INVALID|invalid api key/i.test(message))return {status:502,error:rejectedKey};
  if(code==='MODEL_NOT_FOUND'||status===404)return {status:502,error:'The configured AI model was not found. Check the model name.'};
  return {status:502,error:'The AI model provider returned an error. Try again shortly.'};
}
// One app per agent domain. Each domain has its own authentication, conversations and routes.
export function createApp({tokens={},store,graphFactory,documentApiUrl,agentId='medical',authenticateRequest,telemetry=async()=>{}}:{
  tokens?:Record<string,string>,store:ConversationStore,graphFactory:GraphFactory,documentApiUrl:string,agentId?:string,authenticateRequest?:express.RequestHandler,telemetry?:Telemetry
}) {
  const app=express();app.disable('x-powered-by');app.use(express.json({limit:'64kb'}));
  app.get('/health',(_req,res)=>res.json({status:'ok'}));app.use('/chat',authenticateRequest ?? authenticate(tokens));
  const config=(owner:string,conversation:string)=>({configurable:{thread_id:createHash('sha256').update(owner+'\0'+conversation).digest('hex')},recursionLimit:80,signal:AbortSignal.timeout(120000)});
  const view=async(graph:Graph,cfg:ReturnType<typeof config>)=>{
    const state=await graph.getState(cfg);
    const pending=state.tasks.flatMap(t=>t.interrupts||[]).map(i=>({interruptId:i.id,...i.value as object}));
    const messages=(state.values.messages||[]).filter((m:any)=>['human','ai'].includes(m._getType())).filter((m:any)=>typeof m.content==='string' && m.content)
      .map((m:any)=>({id:m.id,role:m._getType()==='human'?'user':'assistant',content:m.content}));
    // Document IDs found in tool results become openable evidence links in the UI.
    const sources=new Set<string>();
    const collect=(value:unknown):void=>{
      if(!value||typeof value!=='object')return;
      for(const [key,entry] of Object.entries(value)){
        if(['documentId','document_id'].includes(key)&&typeof entry==='string'&&id.safeParse(entry).success)sources.add(entry);
        else if(entry&&typeof entry==='object')collect(entry);
      }
    };
    for(const message of state.values.messages||[])if(message._getType()==='tool'){try{collect(JSON.parse(String(message.content)));}catch{}}
    const v=state.values,stats={modelCalls:v.steps||0,toolCalls:v.toolCalls||0,toolErrors:v.toolErrors||0,inputTokens:v.inputTokens||0,outputTokens:v.outputTokens||0};
    return {messages,pending,sources:[...sources],stats,status:pending.length?'awaiting_approval':'completed'};
  };
  app.post('/chat/conversations',async(req,res)=>{
    const body=z.object({agent:z.literal(agentId).default(agentId)}).strict().parse(req.body||{});
    res.status(201).json(await store.create(res.locals.principal.ownerId,body.agent));
  });
  app.get('/chat/conversations',async(_req,res)=>res.json((await store.list(res.locals.principal.ownerId)).filter(row=>row.agent_id===agentId)));
  app.get('/chat/conversations/:id/messages',async(req,res)=>{
    const conversation=id.parse(req.params.id),{ownerId,token}=res.locals.principal;
    const row=await store.get(ownerId,conversation);if(!row || row.agent_id!==agentId){res.status(404).json({error:'conversation not found'});return;}
    res.json(await view(graphFactory(token,row.agent_id),config(ownerId,conversation)));
  });
  const execute:express.RequestHandler=async(req,res,next)=>{
    let claimed=false,conversation='',owner='';const started=Date.now();
    try {
      const approval=req.path.startsWith('/chat/approvals/');
      const body=approval
        ? z.object({requestId:id,callId:z.string().min(1),interruptId:z.string().min(1),approved:z.boolean(),args:z.record(z.string(),z.unknown()).optional()}).strict().parse(req.body)
        : z.object({requestId:id,conversationId:id,text:z.string().trim().min(1).max(4000)}).strict().parse(req.body);
      conversation=approval?id.parse(req.params.id):(body as {conversationId:string}).conversationId;
      const principal=res.locals.principal;owner=principal.ownerId;
      const row=await store.get(owner,conversation);if(!row || row.agent_id!==agentId){res.status(404).json({error:'conversation not found'});return;}
      const fingerprint=createHash('sha256').update(JSON.stringify({approval,body})).digest('hex');
      const cached=await store.cached(conversation,body.requestId);
      if(cached){if(cached.fingerprint!==fingerprint){res.status(409).json({error:'request ID was already used'});return;}res.json(cached.result);return;}
      claimed=await store.claim(owner,conversation);if(!claimed){res.status(409).json({error:'conversation is busy; retry shortly'});return;}
      // Re-check after acquiring the lease to cover concurrent duplicates.
      const second=await store.cached(conversation,body.requestId);
      if(second){if(second.fingerprint!==fingerprint){res.status(409).json({error:'request ID was already used'});return;}res.json(second.result);return;}
      const graph=graphFactory(principal.token,row.agent_id),cfg=config(owner,conversation);
      const snapshot=await view(graph,cfg);
      let input:any;
      if(approval){
        const b=body as {approved:boolean,args?:Record<string,unknown>,callId:string,interruptId:string};
        const pending=snapshot.pending[0] as {callId?:string,interruptId?:string,args?:Record<string,unknown>}|undefined;
        if(!pending || pending.callId!==b.callId || pending.interruptId!==b.interruptId){res.status(409).json({error:'approval is no longer pending'});return;}
        if(b.args && ['id','documentId','version'].some(key=>JSON.stringify(b.args?.[key])!==JSON.stringify(pending.args?.[key]))){res.status(400).json({error:'approval cannot change the target record or version'});return;}
        input=new Command({resume:{approved:b.approved,args:b.args}});
      }else{
        if(snapshot.pending.length){res.status(409).json({error:'review the pending action first'});return;}
        input={messages:[new HumanMessage((body as {text:string}).text)],steps:0,toolCalls:0,toolErrors:0,inputTokens:0,outputTokens:0};
      }
      // SSE is opt-in; final state is also persisted and can be read after reconnect.
      const streaming=Boolean(req.get('accept')?.includes('text/event-stream'));
      if(streaming){res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});res.flushHeaders();res.write('event: status\ndata: {"status":"running"}\n\n');}
      const send=(event:string,data:unknown)=>{if(streaming&&!res.writableEnded)res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);};
      // updates: one status per graph step. messages: model tokens, so answers appear while they are generated.
      // Only text from the agent node is streamed; tool results and tool-call arguments never are.
      for await(const [mode,chunk] of await graph.stream(input,{...cfg,streamMode:streaming?['updates','messages']:['updates']}) as AsyncIterable<[string,any]>){
        if(mode==='updates'){
          const node=Object.keys(chunk)[0],tool=node==='execute'?chunk.execute?.messages?.[0]?.name:undefined;
          send('status',tool?{node,tool}:{node});
        }else if(mode==='messages'){
          const [message,meta]=chunk;
          if(meta?.langgraph_node==='agent'&&typeof message?.content==='string'&&message.content&&!message.tool_call_chunks?.length)send('token',{text:message.content});
        }
      }
      const result=await view(graph,cfg);await store.save(conversation,body.requestId,fingerprint,result);
      // Metrics never block or fail the user's request.
      const metric={requestId:body.requestId,agentId,status:result.status,durationMs:Date.now()-started,...result.stats};
      try{await store.recordMetric(metric);await telemetry(metric);}catch{console.warn('Metadata reporting unavailable');}
      if(streaming){res.write('event: result\ndata: '+JSON.stringify(result)+'\n\n');res.end();}else res.json(result);
    }catch(error){
      const model=modelFailure(error);
      if(model)console.error(`Model provider error: ${model.status} ${(error as Error).name||'Error'}`);
      if(res.headersSent){res.write('event: error\ndata: '+JSON.stringify({error:model?.error||'Execution failed; reload conversation state'})+'\n\n');res.end();}
      else if(model)res.status(model.status).json({error:model.error});else next(error);
    }
    finally {if(claimed)await store.release(owner,conversation);}
  };
  app.post('/chat/messages',execute);app.post('/chat/approvals/:id',execute);
  if(agentId==='medical'){
  const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024}});
  app.post('/chat/documents',upload.single('file'),async(req,res)=>{
    if(!req.file || !['application/pdf','image/png','image/jpeg','image/webp'].includes(req.file.mimetype)){res.status(400).json({error:'upload a PDF, PNG, JPEG or WebP file'});return;}
    const form=new FormData();form.append('file',new Blob([new Uint8Array(req.file.buffer)],{type:req.file.mimetype}),req.file.originalname);
    const result=await new DocumentClient(documentApiUrl,res.locals.principal.token).request('documents','POST',form);res.status(202).json(result);
  });
  app.get('/chat/documents/:id/source',async(req,res)=>{
    const response=await new DocumentClient(documentApiUrl,res.locals.principal.token).source(id.parse(req.params.id));
    res.set('Content-Type',response.headers.get('content-type')||'application/octet-stream');
    res.set('Content-Disposition',response.headers.get('content-disposition')||'attachment');res.set('X-Content-Type-Options','nosniff');
    if(!response.body){res.status(502).end();return;}
    const stream=Readable.fromWeb(response.body as any);stream.on('error',()=>res.destroy());stream.pipe(res);
  });
  app.get('/chat/documents/:id',async(req,res)=>res.json(await new DocumentClient(documentApiUrl,res.locals.principal.token).request('documents/'+id.parse(req.params.id))));
  }
  app.use((error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
    if (error instanceof multer.MulterError) {
      res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({error:error.code === 'LIMIT_FILE_SIZE' ? 'File must be 10 MB or smaller' : 'Invalid upload'});return;
    }
    // Body-parser errors (malformed JSON, oversized body) carry their own client status.
    const parser=error&&typeof error==='object'&&'expose' in error&&typeof (error as {status?:unknown}).status==='number'?(error as unknown as {status:number}).status:0;
    if(parser===413){res.status(413).json({error:'request body too large'});return;}
    const status=error instanceof z.ZodError||parser===400?400:error instanceof ApiError?error.status:500;
    if(status===500)console.error('Request failed:',(error as Error)?.name||'Error');
    res.status(status).json({error:status===400?'invalid input':status===500?'internal error':(error as Error).message});
  });
  return app;
}
