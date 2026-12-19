import { Annotation, StateGraph, START, END, interrupt, MemorySaver, messagesStateReducer, type BaseCheckpointSaver } from '@langchain/langgraph';
import { AIMessage, BaseMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { createHash, randomUUID } from 'node:crypto';
import { ApiError } from './client.js';
// invalid: field errors found when the model proposed this write. Set only by the agent node, so calls checkpointed
// before this field existed carry no mark and still go to human review.
type Call = {name:string,id:string,args:Record<string,unknown>,operationKey?:string,invalid?:string};
export const State = Annotation.Root({
  messages:Annotation<BaseMessage[]>({reducer:messagesStateReducer,default:()=>[]}),
  calls:Annotation<Call[]>({reducer:(_a,b)=>b,default:()=>[]}),
  cursor:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  steps:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  // Per-message execution counters, reset by the API with steps. Reported as metadata-only metrics.
  toolCalls:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  toolErrors:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  inputTokens:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  outputTokens:Annotation<number>({reducer:(_a,b)=>b,default:()=>0}),
  approval:Annotation<{approved:boolean,args?:Record<string,unknown>,invalid?:string}|null>({reducer:(_a,b)=>b,default:()=>null}),
  // Operation IDs of writes whose outcome is unknown, keyed by tool and arguments, so a re-proposal replays the same operation.
  unknownOps:Annotation<Record<string,string>>({reducer:(a,b)=>({...a,...b}),default:()=>({})}),
});

function stableJson(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(stableJson).join(',')+']';
  if(value && typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stableJson((value as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(value)??'null';
}
type Schema={safeParse?:(v:unknown)=>{success:boolean,error?:{issues:{path:PropertyKey[],message:string}[]}}};
// Field errors the tool's own schema reports for these arguments, or undefined when they are valid.
function schemaIssues(tool:StructuredToolInterface|undefined,args:unknown):string|undefined{
  const checked=(tool as {schema?:Schema}|undefined)?.schema?.safeParse?.(args);
  if(!checked || checked.success)return undefined;
  return (checked.error?.issues||[]).map(i=>(i.path.map(String).join('.')||'input')+': '+i.message).join('; ')||'input: invalid';
}
export interface Model { invoke(messages:BaseMessage[],config?:RunnableConfig):Promise<AIMessage> }
// Shown to the model when a write may have been applied but its response was lost.
const defaultUnknownOutcome='The change may have been saved. Read the current records before proposing it again; do not claim success or failure.';
// A service refusal the model can explain to the user, keyed by the service's HTTP status. The service's own message
// is never forwarded. A stale version or duplicate record (409) is not the same as a missing record (404).
const refusals:Record<number,{reason:string,message:string}>={
  400:{reason:'invalid_request',message:'The service rejected the request as invalid. Nothing was changed. Do not claim success or invent results.'},
  404:{reason:'not_found',message:'The record was not found, or it is not yours. Nothing was changed. Do not claim success or invent results.'},
  409:{reason:'conflict',message:'The service refused this because it conflicts with the stored data: for example the record changed since it was read, or a different record already exists. Nothing was changed. Read the current record before proposing again; do not claim success.'},
};
// prepareArgs: optional per-domain clean-up of a proposed call's arguments (for example placeholder text to null), applied
// before validation and review, so the reviewer sees exactly what would be saved.
export type PrepareArgs=(tool:string,args:Record<string,unknown>)=>Record<string,unknown>;
export function buildAgent({model,tools,writes,prompt,checkpointer=new MemorySaver(),maxSteps=12,maxToolCalls=20,maxCallsPerTurn=8,unknownOutcomeMessage=defaultUnknownOutcome,prepareArgs}: {
  model:Model,tools:StructuredToolInterface[],writes:Set<string>,prompt:string,checkpointer?:BaseCheckpointSaver,maxSteps?:number,maxToolCalls?:number,maxCallsPerTurn?:number,unknownOutcomeMessage?:string,prepareArgs?:PrepareArgs
}) {
  const registry=new Map(tools.map(t=>[t.name,t]));
  const next=(s:typeof State.State):'review'|'execute'|'agent'=>s.cursor < s.calls.length ? writes.has(s.calls[s.cursor].name)?'review':'execute':'agent';
  return new StateGraph(State)
    .addNode('agent',async(s,config)=>{
      if(s.steps>=maxSteps || s.toolCalls>=maxToolCalls) return {messages:[new AIMessage('Execution limit reached. Please narrow your request.')],calls:[],cursor:0};
      const response=await model.invoke([new SystemMessage(prompt),...s.messages],config);
      const usage={inputTokens:s.inputTokens+(response.usage_metadata?.input_tokens||0),outputTokens:s.outputTokens+(response.usage_metadata?.output_tokens||0)};
      // A tool-call message must be followed by its results, so an over-budget turn is replaced, not appended.
      if((response.tool_calls||[]).length>maxCallsPerTurn)return {messages:[new AIMessage('Too many tool operations proposed. Please narrow your request.')],calls:[],cursor:0,steps:s.steps+1,...usage};
      // One key per model turn; it is checkpointed with the calls so replays after approval reuse the same operation IDs.
      const operationKey=randomUUID();
      // A write proposal that its own tool would reject is marked here, never shown to the reviewer, and returned to the model with the reasons.
      const calls=(response.tool_calls||[]).map((c,i)=>{
        const args=prepareArgs?prepareArgs(c.name,c.args):c.args;
        const call:Call={name:c.name,id:c.id||`call-${s.steps}-${i}`,args,operationKey};
        const invalid=writes.has(c.name)?schemaIssues(registry.get(c.name),args):undefined;
        return invalid?{...call,invalid}:call;
      });
      return {messages:[response],calls,cursor:0,steps:s.steps+1,approval:null,...usage};
    })
    .addNode('review',async s=>{
      const call=s.calls[s.cursor];
      // Only calls the agent node marked invalid skip review. Unmarked calls, including ones paused before a deploy,
      // always pause; the reviewed arguments are validated by the tool in the execute node.
      if(call.invalid)return {approval:{approved:false,invalid:call.invalid}};
      // Pause before any side effect. Resume is accepted only by the authenticated API.
      const decision=interrupt({callId:call.id,tool:call.name,args:call.args});
      if(!decision || typeof decision.approved!=='boolean') throw new Error('Explicit approval decision required');
      return {approval:{approved:decision.approved,args:decision.args}};
    })
    .addNode('execute',async(s,config)=>{
      const call=s.calls[s.cursor],tool=registry.get(call.name);
      let content:string,unknownOps:Record<string,string>={},failed=false;
      if(s.approval?.invalid){failed=true;content=JSON.stringify({error:'invalid_proposal',message:'Not shown to the user. Fix these fields and propose again: '+s.approval.invalid});}
      else if(writes.has(call.name) && s.approval?.approved!==true) content=JSON.stringify({status:'rejected',message:'User rejected this change. Do not retry without a new user request.'});
      else if(s.toolCalls>=maxToolCalls) content=JSON.stringify({error:'tool_budget_exhausted',message:'Tool budget for this request is used up. Do not claim this operation ran.'});
      else if(!tool) content=JSON.stringify({error:'unsupported_tool'});
      else {
        const args=s.approval?.args ?? call.args;
        const rejected=writes.has(call.name)?schemaIssues(tool,args):undefined;
        const argsKey=createHash('sha256').update(call.name+'\0'+stableJson(args)).digest('hex');
        // Derived from checkpointed identifiers, so the model cannot choose idempotency keys.
        // A re-proposal of a write whose outcome was unknown reuses that write's operation ID.
        const operationId=s.unknownOps[argsKey] ?? createHash('sha256').update(String(config.configurable?.thread_id)+'\0'+(call.operationKey||'')+'\0'+call.id).digest('hex');
        // Approved arguments the tool rejects (for example a reviewer's edit) are explained to the model and never sent.
        if(rejected){failed=true;content=JSON.stringify({error:'invalid_arguments',message:'The reviewed values were rejected: '+rejected+'. Nothing was saved. Do not claim success.'});}
        else try { content=String(await tool.invoke(args,{...config,configurable:{...config.configurable,operationId}})); }
        catch (error) {
          failed=true;
          const unknown=writes.has(call.name) && error instanceof ApiError && error.status >= 500;
          if(unknown) unknownOps={[argsKey]:operationId};
          content = unknown
            ? JSON.stringify({error:'outcome_unknown',message:unknownOutcomeMessage})
            : JSON.stringify({error:'tool_failed',...(error instanceof ApiError&&refusals[error.status])||{message:'The operation did not complete. Do not claim success or invent results.'}});
        }
      }
      return {messages:[new ToolMessage({content,tool_call_id:call.id,name:call.name})],cursor:s.cursor+1,approval:null,unknownOps,toolCalls:s.toolCalls+1,toolErrors:s.toolErrors+(failed?1:0)};
    })
    .addEdge(START,'agent')
    .addConditionalEdges('agent',s=>s.calls.length?next(s):END,['review','execute',END])
    .addEdge('review','execute')
    .addConditionalEdges('execute',next,['review','execute','agent'])
    .compile({checkpointer});
}
