import { ChatOpenAI } from '@langchain/openai';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
export function createModel(env:NodeJS.ProcessEnv=process.env){
  const provider=env.AI_PROVIDER==='auto'||!env.AI_PROVIDER ? env.GEMINI_API_KEY?'gemini':'openai' : env.AI_PROVIDER;
  if(provider==='gemini'){
    if(!env.GEMINI_API_KEY)throw new Error('GEMINI_API_KEY required');
    return new ChatGoogleGenerativeAI({apiKey:env.GEMINI_API_KEY,model:env.GEMINI_MODEL||'gemini-2.5-flash',temperature:0,maxRetries:1});
  }
  if(provider!=='openai')throw new Error('AI_PROVIDER must be auto, openai or gemini');
  if(!env.OPENAI_API_KEY)throw new Error('OPENAI_API_KEY required');
  return new ChatOpenAI({apiKey:env.OPENAI_API_KEY,model:env.OPENAI_MODEL||'gpt-4o-mini',temperature:0,timeout:40000,maxRetries:1});
}
