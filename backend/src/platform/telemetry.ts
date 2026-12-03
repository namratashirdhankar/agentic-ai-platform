import { Client } from 'langsmith';
export type RunMetric={requestId:string,agentId:string,status:string,durationMs:number,modelCalls:number,toolCalls:number,toolErrors:number,inputTokens:number,outputTokens:number};
export function safeMetric(input:RunMetric):RunMetric{
  return {requestId:input.requestId,agentId:input.agentId,status:input.status,durationMs:input.durationMs,modelCalls:input.modelCalls,toolCalls:input.toolCalls,toolErrors:input.toolErrors,inputTokens:input.inputTokens,outputTokens:input.outputTokens};
}
export function metadataTracer(env:NodeJS.ProcessEnv=process.env){
  if(env.LANGSMITH_METADATA_TRACING!=='true')return async(_metric:RunMetric)=>{};
  if(!env.LANGSMITH_API_KEY)throw new Error('LANGSMITH_API_KEY required for metadata tracing');
  const client=new Client({apiKey:env.LANGSMITH_API_KEY});
  return async(metric:RunMetric)=>{
    const safe=safeMetric(metric),end=Date.now();
    await client.createRun({name:'agent-execution-metadata',run_type:'chain',id:safe.requestId,
      project_name:env.LANGSMITH_PROJECT||'agentic-platform-metadata',inputs:{agent:safe.agentId},outputs:safe,
      start_time:end-safe.durationMs,end_time:end});
  };
}
