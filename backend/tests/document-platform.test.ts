import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { alice, bob, platformPath, scriptedModel, startStack } from './helpers/document-platform.js';

// Runs the real document platform API and worker in-process (ai-document-intelligence-platform checkout).
// OCR, LLM extraction and embeddings are synthetic; everything else is the production code path.
test('medical agent against the real document platform: upload, extract, approve, save, index, search and open source',
  { skip: !platformPath }, async () => {
  // Scripted model: chooses the next tool from the last message, like a real tool-calling model would.
  const { model, used } = scriptedModel(({ last, text, tool, result, call, say }) => {
    if (last._getType() === 'human') return text.startsWith('Find') ? call('search_prescriptions', { medicine: 'Example' }) : call('extract_document', { documentId: text.match(/[0-9a-f-]{36}/)![0] });
    if (result?.error) return say('Tool failed: ' + result.error);
    switch (tool) {
      case 'extract_document': return call('create_prescription', result.draft);
      case 'create_prescription': return call('index_document', { documentId: result.document_id });
      case 'index_document': return say(`Saved and indexed ${result.chunks} chunk(s) from ${result.documentId}`);
      case 'search_prescriptions': return call('semantic_search', { query: 'blood pressure', mode: 'hybrid', limit: 3 });
      case 'semantic_search': return say('Documented: ' + result.results[0].text.split('\n').at(-1));
      default: throw new Error('unexpected tool ' + tool);
    }
  });
  const { records, request, close } = await startStack(model);
  try {
    const form = new FormData(); form.append('file', new Blob(['synthetic PNG test payload'], { type: 'image/png' }), 'synthetic.png');
    const uploaded = await request('/chat/documents', 'POST', form); assert.equal(uploaded.status, 202); const doc = await uploaded.json();
    assert.equal((await (await request('/chat/documents/' + doc.id)).json()).status, 'completed');
    assert.equal((await request('/chat/documents/' + doc.id, 'GET', undefined, bob)).status, 404);

    const conversation = await (await request('/chat/conversations', 'POST', { agent: 'medical' })).json();
    const proposal = await (await request('/chat/messages', 'POST', { conversationId: conversation.id, requestId: randomUUID(), text: 'Save document ' + doc.id })).json();
    assert.equal(proposal.status, 'awaiting_approval');
    assert.equal((await records.query('SELECT * FROM prescriptions')).rows.length, 0);
    const pending = proposal.pending[0]; assert.equal(pending.tool, 'create_prescription'); assert.equal(pending.args.medicines[0].dosage, null);

    const approval = { requestId: randomUUID(), callId: pending.callId, interruptId: pending.interruptId, approved: true,
      args: { ...pending.args, medicines: [{ ...pending.args.medicines[0], dosage: '5 mg' }], verificationStatus: 'verified' } };
    assert.equal((await request('/chat/approvals/' + conversation.id, 'POST', approval, bob)).status, 404);
    const saved = await (await request('/chat/approvals/' + conversation.id, 'POST', approval)).json();
    assert.equal(saved.status, 'completed'); assert.match(saved.messages.at(-1).content, /Saved and indexed 1 chunk/);
    const rows = (await records.query<any>('SELECT * FROM prescriptions')).rows;
    assert.equal(rows.length, 1); assert.equal(rows[0].owner_id, 'alice'); assert.equal(rows[0].medicines[0].dosage, '5 mg');
    assert.equal((await records.query('SELECT * FROM document_chunks')).rows.length, 1);
    assert.ok(saved.stats.toolCalls >= 1);

    const found = await (await request('/chat/messages', 'POST', { conversationId: conversation.id, requestId: randomUUID(), text: 'Find Example medicine' })).json();
    assert.match(found.messages.at(-1).content, /Example medicine for blood pressure/);
    assert.ok(found.sources.includes(doc.id));
    assert.deepEqual(used, ['extract_document', 'create_prescription', 'index_document', 'search_prescriptions', 'semantic_search']);

    const source = await request(`/chat/documents/${doc.id}/source`); assert.equal(source.status, 200);
    assert.equal(await source.text(), 'synthetic PNG test payload');
    assert.equal((await request(`/chat/documents/${doc.id}/source`, 'GET', undefined, bob)).status, 404);
  } finally { await close(); }
});
