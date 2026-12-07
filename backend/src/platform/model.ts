import { ChatOpenAI } from '@langchain/openai';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
export class MissingModelKeyError extends Error {}
export function createModel(env:NodeJS.ProcessEnv=process.env){
  const provider=env.AI_PROVIDER==='auto'||!env.AI_PROVIDER ? env.GEMINI_API_KEY?'gemini':'openai' : env.AI_PROVIDER;
  if(provider==='gemini'){
    if(!env.GEMINI_API_KEY)throw new MissingModelKeyError('GEMINI_API_KEY required');
    return new ChatGoogleGenerativeAI({apiKey:env.GEMINI_API_KEY,model:env.GEMINI_MODEL||'gemini-2.5-flash',temperature:0,maxRetries:1});
  }
  if(provider!=='openai')throw new Error('AI_PROVIDER must be auto, openai or gemini');
  if(!env.OPENAI_API_KEY)throw new MissingModelKeyError('OPENAI_API_KEY required');
  return new ChatOpenAI({apiKey:env.OPENAI_API_KEY,model:env.OPENAI_MODEL||'gpt-4o-mini',temperature:0,timeout:40000,maxRetries:1});
}

export class ModelUnavailableError extends Error {}
// Stand-in used when no provider key is configured, so the service can start and report it clearly.
export function unavailableModel(reason:string){
  const model={bindTools:()=>model,invoke:async(_messages?:unknown,_config?:unknown):Promise<never>=>{throw new ModelUnavailableError(reason);}};
  return model;
}
export function createModelOrUnavailable(env:NodeJS.ProcessEnv=process.env){
  try{return {model:createModel(env),unavailableReason:undefined};}
  catch(error){
    // Only a missing key degrades to "not connected"; misconfiguration such as an invalid AI_PROVIDER fails startup.
    if(!(error instanceof MissingModelKeyError))throw error;
    console.warn('AI model unavailable: '+(error as Error).message+'. Chat requests will report the assistant as not connected.');
    return {model:unavailableModel('The assistant is not connected to an AI model yet.'),unavailableReason:'The assistant is not connected to an AI model yet.'};
  }
}
