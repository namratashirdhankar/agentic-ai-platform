// Medical content stays out of remote traces. Add a redacting tracer before enabling tracing.
process.env.LANGSMITH_TRACING='false';process.env.LANGCHAIN_TRACING_V2='false';
import pg from 'pg';
import { ChatOpenAI } from '@langchain/openai';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { ConversationStore } from './platform/store.js';
import { createApp } from './platform/app.js';
import { buildAgent } from './platform/graph.js';
import { DocumentClient } from './platform/client.js';
import { medicalTools,writeTools } from './agents/medical/tools.js';
import { medicalPrompt } from './agents/medical/prompt.js';
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL required for durable checkpoints');
if(!process.env.OPENAI_API_KEY)throw new Error('OPENAI_API_KEY required; tests use an injected model');
const tokens=JSON.parse(process.env.API_TOKENS||'{}');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const store=new ConversationStore(pool);await store.setup();
const checkpointer=PostgresSaver.fromConnString(process.env.DATABASE_URL);await checkpointer.setup();
const apiUrl=process.env.DOCUMENT_API_URL||'http://localhost:3000/api/v1/';
const app=createApp({tokens,store,documentApiUrl:apiUrl,graphFactory:(token,agent)=>{
  if(agent!=='medical')throw new Error('unsupported agent');
  const tools=medicalTools(new DocumentClient(apiUrl,token));
  const model=new ChatOpenAI({model:process.env.OPENAI_MODEL||'gpt-4o-mini',temperature:0,timeout:40000,maxRetries:1}).bindTools(tools);
  return buildAgent({model,tools,writes:writeTools,prompt:medicalPrompt+'\nCurrent time: '+new Date().toISOString()+'; user timezone: Asia/Kolkata.',checkpointer});
}});
const server=app.listen(Number(process.env.PORT||3001),()=>console.log('Agent API listening'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(async()=>{await pool.end();await checkpointer.end();process.exit(0);}));
