import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ConversationStore } from '../src/platform/store.js';
import { createApp } from '../src/platform/app.js';
import { once } from 'node:events';
test('upload proxy requires auth and forwards the user credential to the document service',async()=>{
  const token='a'.repeat(40);let calls=0;
  const upstream=express();upstream.post('/api/v1/documents',(req,res)=>{assert.equal(req.get('authorization'),`Bearer ${token}`);calls++;res.status(202).json({id:'doc',status:'queued'});});
  const source=upstream.listen(0,'127.0.0.1');await once(source,'listening');const a=source.address();if(!a||typeof a==='string')throw new Error();
  const app=createApp({tokens:{[token]:'alice'},store:{} as ConversationStore,graphFactory:()=>{throw new Error('not used');},documentApiUrl:`http://127.0.0.1:${a.port}/api/v1/`});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const b=server.address();if(!b||typeof b==='string')throw new Error();const base=`http://127.0.0.1:${b.port}`;
  try{
    assert.equal((await fetch(base+'/chat/documents',{method:'POST'})).status,401);
    const form=new FormData();form.append('file',new Blob(['synthetic'],{type:'image/png'}),'synthetic.png');
    const result=await fetch(base+'/chat/documents',{method:'POST',headers:{authorization:`Bearer ${token}`},body:form});assert.equal(result.status,202);assert.equal(calls,1);
    const invalid=new FormData();invalid.append('file',new Blob(['script'],{type:'text/html'}),'bad.html');
    assert.equal((await fetch(base+'/chat/documents',{method:'POST',headers:{authorization:`Bearer ${token}`},body:invalid})).status,400);assert.equal(calls,1);
    const oversized=new FormData();oversized.append('file',new Blob([new Uint8Array(10*1024*1024+1)],{type:'image/png'}),'large.png');
    assert.equal((await fetch(base+'/chat/documents',{method:'POST',headers:{authorization:`Bearer ${token}`},body:oversized})).status,413);assert.equal(calls,1);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await new Promise<void>(resolve=>source.close(()=>resolve()));}
});
