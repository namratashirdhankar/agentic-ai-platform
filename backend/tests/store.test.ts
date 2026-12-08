import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { ConversationStore } from '../src/platform/store.js';

test('ORM migrations retain data on rerun, owner isolation and claim atomicity', async () => {
  const database = new PGlite();
  const store = new ConversationStore(database);
  try {
    await store.setup();
    const conversation = await store.create('alice', 'medical');
    const requestId = randomUUID();
    const result = { messages: [{ content: 'A result', role: 'assistant' }], pending: [] };
    await store.save(conversation.id, requestId, 'fingerprint', result);
    await store.setup();
    assert.equal((await store.list('alice')).length, 1);
    assert.deepEqual(await store.list('bob'), []);
    assert.equal(await store.get('bob', conversation.id), undefined);
    assert.equal(await store.claim('bob', conversation.id), false);
    const claims = await Promise.all([store.claim('alice', conversation.id), store.claim('alice', conversation.id)]);
    assert.equal(claims.filter(Boolean).length, 1);
    await store.release('bob', conversation.id);
    assert.equal(await store.claim('alice', conversation.id), false);
    await store.release('alice', conversation.id);
    assert.equal(await store.claim('alice', conversation.id), true);
    assert.deepEqual(await store.cached(conversation.id, requestId), { fingerprint: 'fingerprint', result });
    await assert.rejects(store.save(conversation.id, requestId, 'changed', {}));
  } finally { await database.close(); }
});

test('ORM baseline adopts the old schema without deleting existing conversations or receipts', async () => {
  const { readFile } = await import('node:fs/promises');
  const database = new PGlite();
  const store = new ConversationStore(database);
  try {
    await database.exec(await readFile(new URL('./fixtures/legacy-conversations.sql', import.meta.url), 'utf8'));
    const conversation = await store.create('existing-owner', 'medical');
    const requestId = randomUUID();
    await store.save(conversation.id, requestId, 'old-request', { preserved: true });
    await store.setup();
    await store.setup();
    assert.equal((await store.list('existing-owner'))[0].id, conversation.id);
    assert.deepEqual(await store.cached(conversation.id, requestId), { fingerprint: 'old-request', result: { preserved: true } });
  } finally { await database.close(); }
});
