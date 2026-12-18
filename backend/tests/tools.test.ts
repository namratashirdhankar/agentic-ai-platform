import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentClient } from '../src/platform/client.js';
import { medicalTools } from '../src/agents/medical/tools.js';
test('medical tool schemas reject injected identity and forward only defined API operations',async()=>{
  const calls:{url:string,init:RequestInit}[]=[];
  const fake=(async(url:unknown,init:RequestInit)=>{calls.push({url:String(url),init});return Response.json({records:[]});}) as typeof fetch;
  const tools=medicalTools(new DocumentClient('http://service/api/v1/','secret',fake));
  const search=tools.find(t=>t.name==='search_prescriptions')!;
  await search.invoke({medicine:'Example'});assert.equal(calls[0].url,'http://service/api/v1/prescriptions?medicine=Example');
  await assert.rejects(search.invoke({medicine:'Example',ownerId:'victim'}));
  assert.equal(calls.length,1);
  const create=tools.find(t=>t.name==='create_prescription')!;
  await assert.rejects(create.invoke({documentId:'invalid',medicines:[{name:'Example'}]}));
});

test('every medical tool is defined with its approval class and a fixed API operation',async()=>{
  const { writeTools } = await import('../src/agents/medical/tools.js');
  const calls:{url:string,method?:string}[]=[];
  const fake=(async(url:unknown,init?:RequestInit)=>{calls.push({url:String(url),method:init?.method});return Response.json({ok:true});}) as typeof fetch;
  const tools=medicalTools(new DocumentClient('http://service/api/v1/','secret',fake));
  const id='11111111-1111-4111-8111-111111111111';
  assert.deepEqual(tools.map(t=>t.name).sort(),['compare_prescriptions','create_prescription','delete_prescription','extract_document','get_medical_history','get_prescription','index_document','search_prescriptions','semantic_search','update_prescription']);
  assert.deepEqual([...writeTools].sort(),['create_prescription','delete_prescription','update_prescription']);
  const run=(name:string,input:Record<string,unknown>)=>tools.find(t=>t.name===name)!.invoke(input);
  await run('get_prescription',{id});await run('get_medical_history',{limit:5});await run('extract_document',{documentId:id});await run('compare_prescriptions',{ids:[id,id]});
  await run('index_document',{documentId:id});await run('semantic_search',{query:'blood pressure',mode:'hybrid',limit:3});
  assert.deepEqual(calls.map(c=>[new URL(c.url).pathname,c.method]),[
    ['/api/v1/prescriptions/'+id,'GET'],['/api/v1/medical-history','GET'],['/api/v1/documents/'+id+'/extract','POST'],['/api/v1/prescriptions/compare','POST'],
    ['/api/v1/documents/'+id+'/index','POST'],['/api/v1/search/semantic','POST']]);
  await assert.rejects(run('semantic_search',{query:'x',mode:'vector'}));
  await assert.rejects(run('semantic_search',{query:'x',ownerId:'victim'}));
  assert.equal(calls.length,6);
  await assert.rejects(run('compare_prescriptions',{ids:[id]}));
  await assert.rejects(run('get_prescription',{id:'../other'}));
});
