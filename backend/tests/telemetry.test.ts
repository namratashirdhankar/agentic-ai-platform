import test from 'node:test';
import assert from 'node:assert/strict';
import { safeMetric } from '../src/platform/telemetry.js';
test('tracing metadata whitelist excludes document text, identities and secrets',()=>{
  const input={requestId:'request',agentId:'medical',status:'completed',durationMs:1,modelCalls:2,toolCalls:1,toolErrors:0,inputTokens:5,outputTokens:2,ownerId:'private-owner',token:'private-secret',messages:['medical content'],prescription:{medicine:'private'}};
  const metric=safeMetric(input);assert.deepEqual(Object.keys(metric).sort(),['requestId','agentId','status','durationMs','modelCalls','toolCalls','toolErrors','inputTokens','outputTokens'].sort());assert.ok(!JSON.stringify(metric).includes('private'));
});
