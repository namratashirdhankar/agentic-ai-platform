// Medical content stays out of remote traces. Add a redacting tracer before enabling tracing.
process.env.LANGSMITH_TRACING='false';process.env.LANGCHAIN_TRACING_V2='false';
import pg from 'pg';
import express from 'express';
import { expensePilotAuthentication } from './platform/delegated-auth.js';
import { expensePilotTools,expensePilotWriteTools } from './agents/expensepilot/tools.js';
import { expensePilotPrompt,expensePilotUnknownOutcome } from './agents/expensepilot/prompt.js';
import { metadataTracer } from './platform/telemetry.js';
import { createModelOrUnavailable } from './platform/model.js';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { ConversationStore } from './platform/store.js';
import { createApp } from './platform/app.js';
import { validateServiceUrl } from './platform/config.js';
import { buildAgent } from './platform/graph.js';
import { DocumentClient } from './platform/client.js';
import { medicalTools,writeTools } from './agents/medical/tools.js';
import { medicalPrompt } from './agents/medical/prompt.js';
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL required for durable checkpoints');
const {model:baseModel,unavailableReason}=createModelOrUnavailable();
const tokens=JSON.parse(process.env.API_TOKENS||'{}');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const store=new ConversationStore(pool);await store.setup();
const checkpointer=PostgresSaver.fromConnString(process.env.DATABASE_URL);await checkpointer.setup();
const apiUrl=process.env.DOCUMENT_API_URL||'http://localhost:3000/api/v1/';
const medicalApp=createApp({tokens,store,unavailableReason,documentApiUrl:apiUrl,telemetry:metadataTracer(),graphFactory:(token,agent)=>{
  if(agent!=='medical')throw new Error('unsupported agent');
  const tools=medicalTools(new DocumentClient(apiUrl,token));
  const model=baseModel.bindTools(tools);
  return buildAgent({model,tools,writes:writeTools,prompt:medicalPrompt+'\nCurrent time: '+new Date().toISOString()+'; user timezone: Asia/Kolkata.',checkpointer});
}});
const app=express();
app.disable('x-powered-by');
const expenseApiUrl=process.env.EXPENSEPILOT_API_URL,sharedSecret=process.env.AGENT_SHARED_SECRET;
if(Boolean(expenseApiUrl)!==Boolean(sharedSecret))throw new Error('Configure EXPENSEPILOT_API_URL and AGENT_SHARED_SECRET together');
if(expenseApiUrl)validateServiceUrl('EXPENSEPILOT_API_URL',expenseApiUrl);
if(expenseApiUrl && sharedSecret){
  const authenticateRequest=expensePilotAuthentication(sharedSecret);
  app.use('/expensepilot',createApp({tokens:{},store,documentApiUrl:apiUrl,agentId:'expensepilot',authenticateRequest,unavailableReason,telemetry:metadataTracer(),graphFactory:(token,agent)=>{
    if(agent!=='expensepilot')throw new Error('unsupported agent');
    const tools=expensePilotTools(new DocumentClient(expenseApiUrl,token));
    return buildAgent({model:baseModel.bindTools(tools),tools,writes:expensePilotWriteTools,unknownOutcomeMessage:expensePilotUnknownOutcome,prompt:expensePilotPrompt+'\nCurrent time: '+new Date().toISOString()+'; user timezone: Asia/Kolkata.',checkpointer});
  }}));
}
app.use(medicalApp);
const server=app.listen(Number(process.env.PORT||3001),()=>console.log('Agent API listening'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(async()=>{await pool.end();await checkpointer.end();process.exit(0);}));
