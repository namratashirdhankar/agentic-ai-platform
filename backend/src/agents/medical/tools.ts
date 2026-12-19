import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { DocumentClient } from '../../platform/client.js';
const id = z.string().uuid();
// Models often write "None" or "N/A" for a missing field. That text would be saved as data, so it is rejected
// and the model must send null. A refine keeps the JSON schema the model sees unchanged; a transform would not.
// The list matches the document platform's: compared case-insensitively, with internal whitespace collapsed
// and one trailing period ignored. Only whole values match, so "Na 135" or "Nil by mouth" are kept.
const placeholders = new Set(['none','null','n/a','na','n.a','nil','unknown','not specified','not mentioned','not available',
  'not provided','not recorded','not applicable']);
export const isPlaceholder = (value:string) => {
  const text = value.trim().replace(/\s+/g,' ').toLowerCase().replace(/\.$/,'');
  return placeholders.has(text) || /^[-\u2013\u2014]+$/.test(text);
};
// Models write placeholders for missing values even when told not to (seen live: 11 rejected proposals in a row).
// Before review, optional fields holding only a placeholder become null, so the reviewer sees an empty field and the
// model does not have to retry. A medicine name cannot be made up, so a placeholder name is still rejected.
const optionalFields = ['prescriptionDate','doctorName','diagnosis','notes'];
const medicineFields = ['dosage','frequency','duration','instructions'];
const blank = (value:unknown) => typeof value === 'string' && (isPlaceholder(value) || !value.trim());
export function prepareMedicalArgs(name:string,args:Record<string,unknown>):Record<string,unknown> {
  if (!writeTools.has(name) || name === 'delete_prescription') return args;
  const out:Record<string,unknown> = { ...args };
  for (const key of optionalFields) if (key in out && blank(out[key])) out[key] = null;
  if (Array.isArray(out.medicines)) out.medicines = out.medicines.map(m => {
    if (!m || typeof m !== 'object') return m;
    const copy:Record<string,unknown> = { ...m as Record<string,unknown> };
    for (const key of medicineFields) if (key in copy && blank(copy[key])) copy[key] = null;
    return copy;
  });
  return out;
}
const text = z.string().trim().min(1).max(2000);
const notPlaceholder = { message: 'Use null for a missing value, not a placeholder such as "None"' };
const nullable = text.refine(value => !isPlaceholder(value), notPlaceholder).nullable().optional();
export const medicine = z.object({ name:text.refine(value => !isPlaceholder(value), { message: 'Give the medicine name as written; leave out a medicine with no name' }),
  dosage:nullable,frequency:nullable,duration:nullable,instructions:nullable }).strict();
export const prescription = z.object({ documentId:id,prescriptionDate:z.string().date().nullable().optional(),doctorName:nullable,diagnosis:nullable,notes:nullable,
  medicines:z.array(medicine).min(1).max(100),verificationStatus:z.enum(['pending','verified','rejected']).optional() }).strict();
const filters = z.object({ medicine:z.string().optional(),doctor:z.string().optional(),fromDate:z.string().date().optional(),toDate:z.string().date().optional(),
  limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).max(100000).optional() }).strict();
const query = (value:Record<string,unknown>) => new URLSearchParams(Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)])).toString();
export function medicalTools(client:DocumentClient) {
  const make = (name:string,description:string,schema:z.ZodType<any>,invoke:(input:any)=>Promise<unknown>) => tool(async input=>JSON.stringify(await invoke(input)),{ name,description,schema });
  return [
    make('index_document','Index an owned processed document for semantic search using configured embeddings. Call after saving or when search has no indexed evidence.',
      z.object({documentId:id}).strict(),input=>client.request(`documents/${input.documentId}/index`,'POST',{})),
    make('semantic_search','Search indexed document text by meaning or hybrid keyword and vector retrieval. Return quoted evidence with source document and chunk IDs.',
      z.object({query:z.string().min(1).max(2000),limit:z.number().int().min(1).max(20).optional(),mode:z.enum(['semantic','hybrid','keyword']).optional()}).strict(),
      input=>client.request('search/semantic','POST',input)),
    make('search_prescriptions','Search your stored prescriptions by documented medicine, doctor or inclusive dates. Results are paginated.',filters,
      input=>client.request('prescriptions?'+query(input))),
    make('get_prescription','Retrieve a prescription by ID, including version and source document.',z.object({id}).strict(),input=>client.request('prescriptions/'+input.id)),
    make('get_medical_history','Retrieve paginated documented medical history. No inferred diagnoses.',filters,input=>client.request('medical-history?'+query(input))),
    make('extract_document','Extract a structured draft from an owned processed document. Missing fields remain null; review before saving.',z.object({documentId:id}).strict(),
      input=>client.request(`documents/${input.documentId}/extract`,'POST',{})),
    make('create_prescription','Propose saving a reviewed prescription record. Requires human approval. Never invent medicines or dosage.',prescription,
      input=>client.request('prescriptions','POST',input)),
    make('update_prescription','Propose correcting an existing record using its current version. Requires human approval; never change treatment on your own.',
      prescription.omit({documentId:true}).partial().extend({id,version:z.number().int().positive()}).strict(),
      ({id,...body})=>client.request('prescriptions/'+id,'PATCH',body)),
    make('delete_prescription','Propose soft-deleting a record at its current version. Requires explicit human approval.',z.object({id,version:z.number().int().positive()}).strict(),
      // The platform answers 204 with no body; the model is told the outcome explicitly.
      async({id,...body})=>{await client.request('prescriptions/'+id,'DELETE',{...body,confirm:true});return {status:'deleted',id};}),
    make('compare_prescriptions','Compare two ordered prescription IDs (before, after) and return documented differences with source IDs.',
      z.object({ids:z.array(id).length(2)}).strict(),input=>client.request('prescriptions/compare','POST',input)),
  ];
}
export const writeTools = new Set(['create_prescription','update_prescription','delete_prescription']);
