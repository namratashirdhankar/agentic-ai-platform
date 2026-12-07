import { createHash, randomUUID } from 'node:crypto';
import { Annotation, StateGraph, START, END, interrupt, MemorySaver, messagesStateReducer, type BaseCheckpointSaver } from '@langchain/langgraph';
import { AIMessage, BaseMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { ApiError } from './client.js';
type Call = {name:string,id:string,args:Record<string,unknown>,operationKey?:string};
export const State = Annotation.Root({
  messages:Annotation<BaseMessage[]>({reducer:messagesStateReducer,default:()=>[]}),
  toolCalls:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  toolErrors:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  inputTokens:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  outputTokens:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  calls:Annotation<Call[]>({reducer:(_a,b)=>b,default:()=>[]}),
  cursor:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  steps:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  approval:Annotation<{approved:boolean,args?:Record<string,unknown>}|null>({reducer:(_a,b)=>b,default:()=>null}),
});
export interface Model { invoke(messages:BaseMessage[],config?:RunnableConfig):Promise<AIMessage> }
// A write that failed in transit (gateway error, timeout, dropped connection) may still have been applied.
const defaultUnknownOutcome='The outcome of this change is unknown: it may or may not have been saved. Read the current records to check before proposing it again, and do not claim success or failure.';
export function buildAgent({model,tools,writes,prompt,checkpointer=new MemorySaver(),maxSteps=12,unknownOutcomeMessage=defaultUnknownOutcome}: {
  model:Model,tools:StructuredToolInterface[],writes:Set<string>,prompt:string,checkpointer?:BaseCheckpointSaver,maxSteps?:number,unknownOutcomeMessage?:string
}) {
  const registry=new Map(tools.map(t=>[t.name,t]));
  const next=(s:typeof State.State):'review'|'execute'|'agent'=>s.cursor < s.calls.length ? writes.has(s.calls[s.cursor].name)?'review':'execute':'agent';
  return new StateGraph(State)
    .addNode('agent',async(s,config)=>{
      if(s.steps>=maxSteps || s.toolCalls>=20) return {messages:[new AIMessage('Execution limit reached. Please narrow your request.')],calls:[],cursor:0};
      const response=await model.invoke([new SystemMessage(prompt),...s.messages],config);
      if((response.tool_calls||[]).length>8)return {messages:[new AIMessage('Too many tool operations proposed. Please narrow your request.')],calls:[],cursor:0};
      const operationKey=randomUUID();
      const calls=(response.tool_calls||[]).map((c,i)=>({name:c.name,id:c.id||`call-${s.steps}-${i}`,args:c.args,operationKey}));
      return {messages:[response],calls,cursor:0,steps:s.steps+1,approval:null,inputTokens:s.inputTokens+(response.usage_metadata?.input_tokens||0),outputTokens:s.outputTokens+(response.usage_metadata?.output_tokens||0)};
    })
    .addNode('review',async s=>{
      const call=s.calls[s.cursor];
      // Pause before any side effect. Resume is accepted only by the authenticated API.
      const decision=interrupt({callId:call.id,tool:call.name,args:call.args});
      if(!decision || typeof decision.approved!=='boolean') throw new Error('Explicit approval decision required');
      return {approval:{approved:decision.approved,args:decision.args}};
    })
    .addNode('execute',async(s,config)=>{
      const call=s.calls[s.cursor],tool=registry.get(call.name);
      let content:string,failed=false;
      if(writes.has(call.name) && s.approval?.approved!==true) content=JSON.stringify({status:'rejected',message:'User rejected this change. Do not retry without a new user request.'});
      else if(s.toolCalls>=20)content=JSON.stringify({error:'tool_budget_exhausted'});
      else if(!tool) content=JSON.stringify({error:'unsupported_tool'});
      else {
        try {
          // Persisted call identity makes replay safe without letting the model choose idempotency keys.
          const operationId=createHash('sha256').update(String(config.configurable?.thread_id)+'\0'+(call.operationKey||'')+'\0'+call.id).digest('hex');
          content=String(await tool.invoke(s.approval?.args ?? call.args,{...config,configurable:{...config.configurable,operationId}}));
        }
        catch(error) {
          failed=true;
          content=writes.has(call.name) && error instanceof ApiError && error.status >= 500
            ? JSON.stringify({error:'outcome_unknown',message:unknownOutcomeMessage})
            : JSON.stringify({error:'tool_failed',message:'The operation did not complete. Do not claim success or invent results.'});
        }
      }
      return {messages:[new ToolMessage({content,tool_call_id:call.id,name:call.name})],cursor:s.cursor+1,approval:null,toolCalls:s.toolCalls+1,toolErrors:s.toolErrors+(failed?1:0)};
    })
    .addEdge(START,'agent')
    .addConditionalEdges('agent',s=>s.calls.length?next(s):END,['review','execute',END])
    .addEdge('review','execute')
    .addConditionalEdges('execute',next,['review','execute','agent'])
    .compile({checkpointer});
}
