import express from 'express';
import { safeMetric, type RunMetric } from './telemetry.js';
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
type Graph=ReturnType<typeof buildAgent>;
const id=z.string().uuid();
export type GraphFactory=(token:string,agent:string)=>Graph;
export function createApp({tokens,store,graphFactory,documentApiUrl,telemetry=async()=>{},agentId='medical',authenticateRequest,unavailableReason}:{tokens:Record<string,string>,store:ConversationStore,graphFactory:GraphFactory,documentApiUrl:string,telemetry?:(metric:RunMetric)=>Promise<void>,agentId?:'medical'|'expensepilot',authenticateRequest?:express.RequestHandler,unavailableReason?:string}) {
  const app=express();app.disable('x-powered-by');app.use(express.json({limit:'64kb'}));
  app.get('/health',(_req,res)=>res.json({status:'ok',assistant:unavailableReason?'unavailable':'ready'}));app.use('/chat',authenticateRequest ?? authenticate(tokens));
  const config=(owner:string,conversation:string)=>({configurable:{thread_id:createHash('sha256').update(owner+'\0'+conversation).digest('hex')},recursionLimit:80,signal:AbortSignal.timeout(120000)});
  const view=async(graph:Graph,cfg:ReturnType<typeof config>)=>{
    const state=await graph.getState(cfg);
    const pending=state.tasks.flatMap(t=>t.interrupts||[]).map(i=>({interruptId:i.id,...i.value as object}));
    const messages=(state.values.messages||[]).filter((m:any)=>['human','ai'].includes(m._getType())).filter((m:any)=>typeof m.content==='string' && m.content)
      .map((m:any)=>({id:m.id,role:m._getType()==='human'?'user':'assistant',content:m.content}));
    const sources=new Set<string>();
    const collect=(value:any):void=>{
      if(!value||typeof value!=='object')return;
      for(const [key,entry] of Object.entries(value)){
        if(['documentId','document_id'].includes(key)&&typeof entry==='string'&&id.safeParse(entry).success)sources.add(entry);
        else if(typeof entry==='object')collect(entry);
      }
    };
    for(const message of state.values.messages||[])if(message._getType()==='tool'){try{collect(JSON.parse(String(message.content)));}catch{}}
    return {messages,pending,sources:[...sources],stats:{modelCalls:state.values.steps||0,toolCalls:state.values.toolCalls||0,toolErrors:state.values.toolErrors||0,inputTokens:state.values.inputTokens||0,outputTokens:state.values.outputTokens||0},status:pending.length?'awaiting_approval':'completed'};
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
      // Without a configured model the service stays up and answers clearly instead of failing mid-run.
      if(unavailableReason){res.status(503).json({error:unavailableReason,code:'assistant_unavailable'});return;}
      const approval=req.path.startsWith('/chat/approvals/');
      const body=approval
        ? z.object({requestId:id,callId:z.string().min(1),interruptId:z.string().min(1).max(200).optional(),approved:z.boolean(),args:z.record(z.string(),z.unknown()).optional()}).strict().refine(body=>agentId!=='expensepilot' || body.interruptId!==undefined,{message:'interruptId required'}).parse(req.body)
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
        const b=body as {approved:boolean,args?:Record<string,unknown>,callId:string,interruptId?:string};
        const pending=snapshot.pending[0] as {callId?:string,interruptId?:string,args?:Record<string,unknown>}|undefined;
        if(!pending || pending.callId!==b.callId || (b.interruptId!==undefined && pending.interruptId!==b.interruptId)){res.status(409).json({error:'approval is no longer pending'});return;}
        if(b.args && ['id','documentId','version','operationId'].some(key=>JSON.stringify(b.args?.[key])!==JSON.stringify(pending.args?.[key]))){res.status(400).json({error:'approval cannot change the target record or version'});return;}
        input=new Command({resume:{approved:b.approved,args:b.args}});
      }else{
        if(snapshot.pending.length){res.status(409).json({error:'review the pending action first'});return;}
        input={messages:[new HumanMessage((body as {text:string}).text)],steps:0,toolCalls:0,toolErrors:0,inputTokens:0,outputTokens:0};
      }
      // SSE is opt-in; final state is also persisted and can be read after reconnect.
      const streaming=Boolean(req.get('accept')?.includes('text/event-stream'));
      if(streaming){res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});res.flushHeaders();res.write('event: status\ndata: {"status":"running"}\n\n');}
      for await(const [mode,update] of await graph.stream(input,{...cfg,streamMode:['updates','messages']})){
        if(!streaming)continue;
        if(mode==='messages'){
          const [message]=update as any;
          if(typeof message.content==='string' && message.content)res.write('event: token\ndata: '+JSON.stringify({text:message.content})+'\n\n');
        }else res.write('event: status\ndata: '+JSON.stringify({node:Object.keys(update)[0]})+'\n\n');
      }
      const result=await view(graph,cfg);await store.save(conversation,body.requestId,fingerprint,result);
      const metric=safeMetric({requestId:body.requestId,agentId:row.agent_id,status:result.status,durationMs:Date.now()-started,...result.stats});
      try{await store.recordMetric(metric);await telemetry(metric);}catch{console.warn('Metadata reporting unavailable');}
      if(streaming){res.write('event: result\ndata: '+JSON.stringify(result)+'\n\n');res.end();}else res.json(result);
    }catch(error){if(res.headersSent){res.write('event: error\ndata: {"error":"Execution failed; reload conversation state"}\n\n');res.end();}else next(error);}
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
    const status=error instanceof z.ZodError?400:error instanceof ApiError?error.status:500;
    res.status(status).json({error:status===400?'invalid input':status===500?'internal error':(error as Error).message});
  });
  return app;
}
