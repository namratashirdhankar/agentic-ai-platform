// Medical content stays out of remote traces. Add a redacting tracer before enabling tracing.
process.env.LANGSMITH_TRACING='false';process.env.LANGCHAIN_TRACING_V2='false';
import express from 'express';
import pg from 'pg';
import { createChatModel } from './platform/model.js';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { ConversationStore } from './platform/store.js';
import { createApp } from './platform/app.js';
import { metadataTracer } from './platform/telemetry.js';
import { buildAgent } from './platform/graph.js';
import { DocumentClient } from './platform/client.js';
import { validateServiceUrl } from './platform/config.js';
import { expensePilotAuthentication } from './platform/delegated-auth.js';
import { medicalTools,writeTools,prepareMedicalArgs } from './agents/medical/tools.js';
import { medicalPrompt } from './agents/medical/prompt.js';
import { expensePilotTools,expensePilotWriteTools } from './agents/expensepilot/tools.js';
import { expensePilotPrompt,expensePilotUnknownOutcome } from './agents/expensepilot/prompt.js';
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL required for durable checkpoints');
createChatModel();// fail fast at startup when no model key is configured
const tokens=JSON.parse(process.env.API_TOKENS||'{}');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const store=new ConversationStore(pool);await store.setup();
const checkpointer=PostgresSaver.fromConnString(process.env.DATABASE_URL);await checkpointer.setup();
const apiUrl=process.env.DOCUMENT_API_URL||'http://localhost:3000/api/v1/';
const time='Current time: '+new Date().toISOString()+'; user timezone: Asia/Kolkata.';
const telemetry=metadataTracer();
const root=express();
// ExpensePilot is mounted only when its shared secret is set; the Worker proxies /agent/platform to /expensepilot/chat.
if(process.env.AGENT_SHARED_SECRET){
  const secret=process.env.AGENT_SHARED_SECRET;
  const expensePilotUrl=validateServiceUrl('EXPENSEPILOT_API_URL',process.env.EXPENSEPILOT_API_URL||'').toString();
  root.use('/expensepilot',createApp({store,telemetry,agentId:'expensepilot',documentApiUrl:expensePilotUrl,authenticateRequest:expensePilotAuthentication(secret),graphFactory:token=>{
    const tools=expensePilotTools(new DocumentClient(expensePilotUrl,token));
    const model=createChatModel().bindTools(tools);
    return buildAgent({model,tools,writes:expensePilotWriteTools,prompt:expensePilotPrompt+'\n'+time,checkpointer,unknownOutcomeMessage:expensePilotUnknownOutcome});
  }}));
}
root.use(createApp({tokens,store,telemetry,documentApiUrl:apiUrl,graphFactory:token=>{
  const tools=medicalTools(new DocumentClient(apiUrl,token));
  const model=createChatModel().bindTools(tools);
  return buildAgent({model,tools,writes:writeTools,prompt:medicalPrompt+'\n'+time,checkpointer,prepareArgs:prepareMedicalArgs});
}}));
const server=root.listen(Number(process.env.PORT||3001),()=>console.log('Agent API listening'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(async()=>{await pool.end();await checkpointer.end();process.exit(0);}));
