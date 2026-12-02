import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentClient, ApiError } from '../src/platform/client.js';
test('client confines destinations, passes authentication and retries reads only',async()=>{
  const calls: RequestInit[]=[];
  const fake = (async (_url: unknown,init:RequestInit)=>{calls.push(init);return calls.length<3?new Response('',{status:503}):Response.json({ok:true});}) as typeof fetch;
  const client = new DocumentClient('http://localhost/api/v1','private-token',fake);
  assert.deepEqual(await client.request('prescriptions'),{ok:true});assert.equal(calls.length,3);
  assert.equal((calls[0].headers as Record<string,string>).authorization,'Bearer private-token');
  for(const path of ['https://evil.example','../secret','/secret']) await assert.rejects(client.request(path),/Invalid/);
  calls.length=0;await assert.rejects(client.request('prescriptions','POST',{}),ApiError);assert.equal(calls.length,1);
});
