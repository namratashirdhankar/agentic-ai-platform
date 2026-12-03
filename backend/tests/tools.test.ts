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
