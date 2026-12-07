import { tool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { DocumentClient } from '../../platform/client.js';

const recordId=z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const money=z.number().positive().max(1_000_000_000).refine(value=>Math.abs(Math.round(value*100)-value*100)<1e-7,'Use at most two decimal places');
const optionalId=recordId.nullable().optional();
const transactionFields={
  amount:money,description:z.string().trim().min(1).max(200),occurredAt:z.string().datetime({offset:true}),
  categoryId:optionalId,subcategoryId:optionalId,accountId:optionalId,note:z.string().max(2000).nullable().optional(),
};
const create=z.object({...transactionFields,type:z.enum(['EXPENSE','INCOME','INVESTMENT'])}).strict();
const update=z.object(transactionFields).partial().extend({id:recordId,version:z.number().int().positive()}).strict()
  .refine(value=>Object.keys(value).some(key=>!['id','version'].includes(key)),'Provide a field to change');
const dates={fromDate:z.string().date(),toDate:z.string().date()};
const query=(value:Record<string,unknown>)=>new URLSearchParams(Object.entries(value).filter(([,entry])=>entry!==undefined).map(([key,entry])=>[key,String(entry)])).toString();
function operationId(config?:RunnableConfig){
  const value=config?.configurable?.operationId;
  if(typeof value!=='string' || !/^[a-f0-9]{64}$/.test(value))throw new Error('Runtime operation ID required');
  return value;
}
export function expensePilotTools(client:DocumentClient){
  const make=(name:string,description:string,schema:z.ZodType<any>,invoke:(input:any,config?:RunnableConfig)=>Promise<unknown>)=>tool(async(input,config)=>JSON.stringify(await invoke(input,config)),{name,description,schema});
  return [
    make('get_finance_options','Get your own active categories, subcategories, payment accounts and friends. Use these IDs rather than inventing them.',z.object({}).strict(),()=>client.request('bootstrap')),
    make('search_transactions','Find your transactions before selecting one to change. Search returns bounded, paginated records with IDs and versions. Dates are inclusive calendar dates.',
      z.object({query:z.string().trim().min(1).max(200).optional(),fromDate:dates.fromDate.optional(),toDate:dates.toDate.optional(),type:z.enum(['EXPENSE','INCOME','INVESTMENT','TRANSFER','FRIEND_EXPENSE','REFUND']).optional(),categoryId:recordId.optional(),limit:z.number().int().min(1).max(50).optional(),offset:z.number().int().min(0).max(100000).optional()}).strict(),
      input=>client.request('transactions?'+query(input))),
    make('get_transaction','Read the exact transaction and its current version before proposing a correction or deletion.',z.object({id:recordId}).strict(),input=>client.request('transactions/'+encodeURIComponent(input.id))),
    make('get_spending_summary','Get server-calculated income, personal expenses, investments and savings for inclusive calendar dates, optionally for one category. Split expenses use your share. Never total model-selected rows yourself.',
      z.object({...dates,categoryId:recordId.optional()}).strict(),input=>client.request('summary?'+query(input))),
    make('create_transaction','Propose a new INR expense, income or investment. Human approval is required before saving. No split or transfer creation through this tool.',create,
      (input,config)=>client.request('transactions','POST',{...input,operationId:operationId(config)})),
    make('update_transaction','Propose changes to an existing plain expense, income or investment using its exact ID and current version. Human approval required. Splits and transfers cannot be changed here.',update,
      ({id,...body},config)=>client.request('transactions/'+encodeURIComponent(id),'PATCH',{...body,operationId:operationId(config)})),
    make('delete_transaction','Propose deleting one exact plain expense, income or investment at its current version. Human approval required. Splits and transfers cannot be deleted here.',
      z.object({id:recordId,version:z.number().int().positive()}).strict(),
      ({id,...body},config)=>client.request('transactions/'+encodeURIComponent(id),'DELETE',{...body,confirm:true,operationId:operationId(config)})),
  ];
}
export const expensePilotWriteTools=new Set(['create_transaction','update_transaction','delete_transaction']);
