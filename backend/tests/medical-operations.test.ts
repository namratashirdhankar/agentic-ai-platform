import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { alice, bob, platformPath, scriptedModel, startStack, type Stack, type Turn } from './helpers/document-platform.js';

// End-to-end tests of the medical agent's update, delete, compare, history and read operations against the real
// document platform (see helpers/document-platform.ts). Each test drives the agent over HTTP with a scripted model
// and checks the rows the document platform actually stored.
const skip = !platformPath;
const medicineList = (records: any[]) => records.map(r => `${r.medicines.map((m: any) => `${m.name} ${m.dosage ?? 'dose not documented'}`).join(', ')} `
  + `(prescription ${r.id}, document ${r.document_id}, version ${r.version})`).join('; ');

// What a tool-calling model does with each request: it reads first, proposes a write with the version it read,
// and answers only from what the tools returned. It never assumes a write succeeded.
function medicalScript(t: Turn) {
  const { text, tool, result, call, say } = t;
  const failure = () => result.reason === 'conflict'
    ? say('I could not save that: the record changed since I read it, so nothing was saved. Please review the current record.')
    : result.reason === 'not_found' ? say('That prescription was not found in your records.')
    : say(`That did not complete (${result.error}). Nothing was changed.`);
  let m: RegExpMatchArray | null;
  if ((m = text.match(/^Correct the dosage of (.+) to (.+)$/))) {
    const [, name, dosage] = m;
    if (!tool) return call('search_prescriptions', { medicine: name });
    if (tool === 'search_prescriptions') {
      const record = result.records?.[0]; if (!record) return say(`No saved prescription lists ${name}.`);
      return call('update_prescription', { id: record.id, version: record.version,
        medicines: record.medicines.map((x: any) => x.name === name ? { ...x, dosage } : x) });
    }
    if (result.status === 'rejected') return say(`Understood. The ${name} dosage was left unchanged.`);
    if (result.error) return failure();
    return say(`Updated: ${name} is now ${result.medicines.find((x: any) => x.name === name).dosage} in prescription ${result.id} (version ${result.version}).`);
  }
  if ((m = text.match(/^Mark the frequency of (.+) as not documented$/))) {
    const [, name] = m;
    if (!tool) return call('search_prescriptions', { medicine: name });
    const record = t.messages.map(x => x._getType() === 'tool' && (x as any).name === 'search_prescriptions' ? JSON.parse(String(x.content)) : null).filter(Boolean).at(-1).records[0];
    // A first attempt writes the placeholder "None"; once told it is invalid, the model sends null.
    const proposal = (frequency: string | null) => call('update_prescription', { id: record.id, version: record.version,
      medicines: record.medicines.map((x: any) => x.name === name ? { ...x, frequency } : x) });
    if (tool === 'search_prescriptions') return proposal('None');
    if (result.error === 'invalid_proposal') return proposal(null);
    if (result.error) return failure();
    return say(`Updated: ${name} frequency is now not documented (version ${result.version}).`);
  }
  if ((m = text.match(/^What dosage of (.+) is saved\?$/))) {
    if (!tool) return call('search_prescriptions', { medicine: m[1] });
    if (result.error) return failure();
    return result.records.length ? say('Saved: ' + medicineList(result.records)) : say(`No saved prescription lists ${m[1]}.`);
  }
  if ((m = text.match(/^Delete the (.+) prescription$/))) {
    if (!tool) return call('search_prescriptions', { medicine: m[1] });
    if (tool === 'search_prescriptions') {
      const record = result.records?.[0]; if (!record) return say(`No saved prescription lists ${m[1]}.`);
      return call('delete_prescription', { id: record.id, version: record.version });
    }
    if (result.status === 'rejected') return say('Understood. The prescription was kept.');
    if (result.error) return failure();
    return result.status === 'deleted' ? say(`Deleted prescription ${result.id}.`) : say('I could not confirm whether the prescription was deleted.');
  }
  if ((m = text.match(/^Update prescription (\S+) at version (\d+): set the dosage of (.+) to (.+)$/))) {
    if (!tool) return call('update_prescription', { id: m[1], version: Number(m[2]), medicines: [{ name: m[3], dosage: m[4] }] });
    if (result.status === 'rejected') return say('Left unchanged.');
    return result.error ? failure() : say(`Updated prescription ${result.id} (version ${result.version}).`);
  }
  if ((m = text.match(/^Delete prescription (\S+) at version (\d+)$/))) {
    if (!tool) return call('delete_prescription', { id: m[1], version: Number(m[2]) });
    return result.error ? failure() : result.status === 'deleted' ? say(`Deleted prescription ${result.id}.`) : say('I could not confirm the deletion.');
  }
  if ((m = text.match(/^Compare prescription (\S+) with (\S+)$/))) {
    if (!tool) return call('compare_prescriptions', { ids: [m[1], m[2]] });
    if (result.error) return failure();
    const names = (list: any[]) => list.map(x => x.name).join(', ') || 'none';
    return say(`Added: ${names(result.added)}. Removed: ${names(result.removed)}. Changed: `
      + (result.changed.map((c: any) => `${c.after.name} ${c.before.dosage} -> ${c.after.dosage}`).join(', ') || 'none')
      + `. Sources: ${result.sources.map((s: any) => `document ${s.documentId} (prescription ${s.prescriptionId})`).join(' and ')}.`);
  }
  if ((m = text.match(/^Show my medical history (\{.*\})$/))) {
    if (!tool) return call('get_medical_history', JSON.parse(m[1]));
    if (result.error) return failure();
    return say((result.records.length ? 'History: ' + medicineList(result.records) : 'No documented history matches.') + (result.hasMore ? ' More records exist.' : ''));
  }
  if ((m = text.match(/^Show prescription (\S+)$/))) {
    if (!tool) return call('get_prescription', { id: m[1] });
    return result.error ? failure() : say('Prescription: ' + medicineList([result]));
  }
  if ((m = text.match(/^Save document (\S+)$/))) {
    if (!tool) return call('extract_document', { documentId: m[1] });
    if (result.error) return failure();
    if (tool === 'extract_document') return call('create_prescription', result.draft);
    if (result.status === 'rejected') return say('Not saved.');
    return say(`Saved prescription ${result.id} for document ${result.document_id} (version ${result.version}).`);
  }
  throw new Error(`unscripted turn: ${text} / ${tool}`);
}

async function withStack(fn: (stack: Stack, model: ReturnType<typeof scriptedModel>) => Promise<void>) {
  const model = scriptedModel(medicalScript), stack = await startStack(model.model);
  try { await fn(stack, model); } finally { await stack.close(); }
}
const lisinopril = { name: 'Lisinopril', dosage: '10 mg', frequency: 'once daily', duration: null, instructions: null };
const last = (view: any) => view.messages.at(-1).content as string;
const auditActions = async (s: Stack, id: string) => (await s.audit(id)).map(a => `${a.action}@${a.version}`);

test('update: a dosage correction is proposed with the version read, approved, saved, audited and found by a later search', { skip }, () =>
  withStack(async (s, { used, received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const proposal = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    assert.equal(proposal.status, 'awaiting_approval'); assert.equal(proposal.pending.length, 1);
    // The reviewer sees the exact arguments that will be sent.
    assert.deepEqual(proposal.pending[0].args, { id: record.id, version: 1, medicines: [{ ...lisinopril, dosage: '20 mg' }] });
    assert.equal(proposal.pending[0].tool, 'update_prescription');
    assert.equal((await s.row(record.id)).medicines[0].dosage, '10 mg', 'nothing is written before approval');

    const approved = await s.approve(conversation, proposal.pending[0]); assert.equal(approved.status, 200);
    const view = await approved.json(); assert.equal(view.status, 'completed');
    const row = await s.row(record.id);
    assert.equal(row.medicines[0].dosage, '20 mg'); assert.equal(row.version, 2); assert.equal(row.deleted_at, null);
    assert.deepEqual(row.medicines, [{ ...lisinopril, dosage: '20 mg' }], 'other fields are kept');
    assert.deepEqual(await auditActions(s, record.id), ['create@1', 'update@2']);
    assert.equal(last(view), `Updated: Lisinopril is now 20 mg in prescription ${record.id} (version 2).`);
    assert.equal(received.at(-1)!.result.version, 2, 'the model answers from the saved record');

    const found = await s.send(conversation, 'What dosage of Lisinopril is saved?');
    assert.match(last(found), /Lisinopril 20 mg .*version 2/); assert.doesNotMatch(last(found), /10 mg/);
    assert.ok(found.sources.includes(record.document_id));
    assert.deepEqual(used, ['search_prescriptions', 'update_prescription', 'search_prescriptions']);
  }));

test('update: values the reviewer edits on the approval card are what is saved, not the model\'s', { skip }, () =>
  withStack(async (s, { received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const { pending: [pending] } = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    assert.equal(pending.args.medicines[0].dosage, '20 mg');
    const edited = { ...pending.args, medicines: [{ ...pending.args.medicines[0], dosage: '25 mg' }] };
    const view = await (await s.approve(conversation, pending, { args: edited })).json();
    const row = await s.row(record.id);
    assert.equal(row.medicines[0].dosage, '25 mg'); assert.equal(row.version, 2);
    assert.deepEqual(await auditActions(s, record.id), ['create@1', 'update@2']);
    assert.equal(received.at(-1)!.result.medicines[0].dosage, '25 mg');
    assert.match(last(view), /Lisinopril is now 25 mg/); assert.doesNotMatch(last(view), /20 mg/);
  }));

test('update: a rejected correction changes nothing and the model is told not to retry', { skip }, () =>
  withStack(async (s, { used, received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const { pending: [pending] } = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    const view = await (await s.approve(conversation, pending, { approved: false })).json();
    assert.equal(view.status, 'completed'); assert.deepEqual(view.pending, []);
    const row = await s.row(record.id);
    assert.equal(row.medicines[0].dosage, '10 mg'); assert.equal(row.version, 1);
    assert.deepEqual(await auditActions(s, record.id), ['create@1']);
    assert.equal(received.at(-1)!.name, 'update_prescription');
    assert.equal(received.at(-1)!.result.status, 'rejected'); assert.match(received.at(-1)!.result.message, /Do not retry/);
    assert.deepEqual(used, ['search_prescriptions', 'update_prescription'], 'no second proposal');
    assert.equal(last(view), 'Understood. The Lisinopril dosage was left unchanged.');
  }));

test('update: a record changed by someone else after the proposal is not overwritten, and the agent says why', { skip }, () =>
  withStack(async (s, { received, answers }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const { pending: [pending] } = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    assert.equal(pending.args.version, 1);
    // The same user changes the record in another client while the proposal waits for review.
    const direct = await s.documentApi('/api/v1/prescriptions/' + record.id, 'PATCH', { version: 1, medicines: [{ ...lisinopril, dosage: '15 mg' }] });
    assert.equal(direct.status, 200);
    // The platform itself refuses the stale version.
    const stale = await s.documentApi('/api/v1/prescriptions/' + record.id, 'PATCH', { version: 1, medicines: [{ ...lisinopril, dosage: '20 mg' }] });
    assert.equal(stale.status, 409); assert.deepEqual(await stale.json(), { error: 'prescription has changed; reload and retry' });

    const view = await (await s.approve(conversation, pending)).json();
    assert.equal(view.status, 'completed');
    const row = await s.row(record.id);
    assert.equal(row.medicines[0].dosage, '15 mg', 'the newer value is kept'); assert.equal(row.version, 2);
    assert.deepEqual(await auditActions(s, record.id), ['create@1', 'update@2'], 'only the direct update is audited');
    // The model is told the write failed because the record changed, and nothing was saved.
    const told = received.at(-1)!;
    assert.equal(told.name, 'update_prescription'); assert.equal(told.result.error, 'tool_failed'); assert.equal(told.result.reason, 'conflict');
    assert.match(told.result.message, /changed since it was read/); assert.match(told.result.message, /Nothing was changed/);
    assert.match(told.result.message, /do not claim success/i);
    assert.match(last(view), /record changed since I read it, so nothing was saved/);
    assert.ok(!answers.some(a => /^Updated/.test(a)), 'no false success claim');
    assert.equal(view.stats.toolErrors, 1);
  }));

test('update: an approval that changes the record ID or version is refused and nothing runs', { skip }, () =>
  withStack(async (s, { used }) => {
    const record = await s.seed({ medicines: [lisinopril] }), other = await s.seed({ medicines: [{ name: 'Metformin', dosage: '500 mg' }] });
    const conversation = await s.conversation();
    const { pending: [pending] } = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    const { id: _id, ...withoutId } = pending.args;
    for (const args of [{ ...pending.args, id: other.id }, { ...pending.args, version: 2 }, { ...pending.args, version: 0 }, withoutId,
      { ...pending.args, documentId: other.document_id }]) {
      const refused = await s.approve(conversation, pending, { args });
      assert.equal(refused.status, 400, JSON.stringify(args));
      assert.deepEqual(await refused.json(), { error: 'approval cannot change the target record or version' });
    }
    for (const id of [record.id, other.id]) { assert.equal((await s.row(id)).version, 1); assert.deepEqual(await auditActions(s, id), ['create@1']); }
    assert.equal((await s.row(record.id)).medicines[0].dosage, '10 mg');
    assert.deepEqual(used, ['search_prescriptions', 'update_prescription'], 'the model was not called again');
    // The original proposal is still pending and can still be decided.
    const state = await (await s.request(`/chat/conversations/${conversation}/messages`)).json();
    assert.equal(state.status, 'awaiting_approval'); assert.deepEqual(state.pending, [pending]);
    assert.equal((await s.approve(conversation, pending)).status, 200);
    assert.equal((await s.row(record.id)).medicines[0].dosage, '20 mg'); assert.equal((await s.row(other.id)).version, 1);
  }));

test('delete: an approved deletion soft-deletes the record, audits it and hides it from search, get and history', { skip }, () =>
  withStack(async (s, { received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const proposal = await s.send(conversation, 'Delete the Lisinopril prescription');
    assert.deepEqual(proposal.pending[0].args, { id: record.id, version: 1 }); assert.equal(proposal.pending[0].tool, 'delete_prescription');
    assert.equal((await s.row(record.id)).deleted_at, null);

    const view = await (await s.approve(conversation, proposal.pending[0])).json();
    const row = await s.row(record.id);
    assert.ok(row.deleted_at instanceof Date, 'soft-deleted, not removed'); assert.equal(row.version, 2);
    assert.deepEqual(await auditActions(s, record.id), ['create@1', 'delete@2']);
    assert.deepEqual(received.at(-1)!.result, { status: 'deleted', id: record.id }, 'the model gets an explicit outcome');
    assert.equal(last(view), `Deleted prescription ${record.id}.`);

    assert.equal(last(await s.send(conversation, 'What dosage of Lisinopril is saved?')), 'No saved prescription lists Lisinopril.');
    assert.equal(last(await s.send(conversation, 'Show prescription ' + record.id)), 'That prescription was not found in your records.');
    assert.equal(received.at(-1)!.result.reason, 'not_found');
    assert.equal(last(await s.send(conversation, 'Show my medical history {}')), 'No documented history matches.');
    assert.equal((await s.documentApi('/api/v1/prescriptions/' + record.id)).status, 404);
    // Deleting the record does not delete its source document: the platform still serves it to its owner only.
    const source = await s.request(`/chat/documents/${record.document_id}/source`);
    assert.equal(source.status, 200); assert.match(await source.text(), /^synthetic PNG /);
    assert.equal((await s.request(`/chat/documents/${record.document_id}/source`, 'GET', undefined, bob)).status, 404);
    // A second deletion of the same version finds nothing to delete.
    const again = await s.send(conversation, `Delete prescription ${record.id} at version 1`);
    await s.approve(conversation, again.pending[0]);
    assert.equal(received.at(-1)!.result.reason, 'not_found'); assert.deepEqual(await auditActions(s, record.id), ['create@1', 'delete@2']);
    // The platform keeps one prescription per document, including deleted ones (README): saving the document again
    // is refused, and the agent does not claim it was saved.
    const resave = await s.send(conversation, 'Save document ' + record.document_id);
    const resaved = await (await s.approve(conversation, resave.pending[0])).json();
    assert.equal(received.at(-1)!.result.reason, 'conflict'); assert.match(last(resaved), /nothing was saved/);
    assert.equal((await s.records.query('SELECT * FROM prescriptions WHERE document_id=$1', [record.document_id])).rows.length, 1);
  }));

test('delete: a rejected deletion keeps the record', { skip }, () =>
  withStack(async (s, { used, received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const { pending: [pending] } = await s.send(conversation, 'Delete the Lisinopril prescription');
    const view = await (await s.approve(conversation, pending, { approved: false })).json();
    const row = await s.row(record.id);
    assert.equal(row.deleted_at, null); assert.equal(row.version, 1); assert.deepEqual(await auditActions(s, record.id), ['create@1']);
    assert.equal(received.at(-1)!.result.status, 'rejected'); assert.equal(last(view), 'Understood. The prescription was kept.');
    assert.deepEqual(used, ['search_prescriptions', 'delete_prescription']);
    assert.equal((await s.documentApi('/api/v1/prescriptions/' + record.id)).status, 200);
  }));

test('compare: documented differences between two saved prescriptions, with both source documents', { skip }, () =>
  withStack(async (s, { received }) => {
    const before = await s.seed({ prescriptionDate: '2026-10-01', medicines: [lisinopril, { name: 'Metformin', dosage: '500 mg' }] });
    const after = await s.seed({ prescriptionDate: '2026-12-01', medicines: [{ ...lisinopril, dosage: '20 mg' }, { name: 'Atorvastatin', dosage: '40 mg' }] });
    const conversation = await s.conversation();
    const view = await s.send(conversation, `Compare prescription ${before.id} with ${after.id}`);
    const { result } = received.at(-1)!;
    const empty = { duration: null, instructions: null, frequency: null };
    assert.deepEqual(result.added, [{ name: 'Atorvastatin', dosage: '40 mg', ...empty }]);
    assert.deepEqual(result.removed, [{ name: 'Metformin', dosage: '500 mg', ...empty }]);
    assert.deepEqual(result.changed, [{ before: lisinopril, after: { ...lisinopril, dosage: '20 mg' } }]);
    assert.deepEqual(result.sources.map((x: any) => [x.prescriptionId, x.documentId]), [[before.id, before.document_id], [after.id, after.document_id]]);
    assert.match(result.note, /not a recommendation/);
    assert.deepEqual([...view.sources].sort(), [before.document_id, after.document_id].sort());
    assert.equal(last(view), `Added: Atorvastatin. Removed: Metformin. Changed: Lisinopril 10 mg -> 20 mg. `
      + `Sources: document ${before.document_id} (prescription ${before.id}) and document ${after.document_id} (prescription ${after.id}).`);
    // Comparing a record with itself is refused by the platform.
    await s.send(conversation, `Compare prescription ${before.id} with ${before.id}`);
    assert.equal(received.at(-1)!.result.error, 'tool_failed'); assert.equal(received.at(-1)!.result.reason, 'invalid_request');
  }));

test('history and get: medicine, doctor and date filters, pagination, and only the user\'s own records', { skip }, () =>
  withStack(async (s, { received }) => {
    const october = await s.seed({ prescriptionDate: '2026-10-05', doctorName: 'Dr Rao', medicines: [lisinopril] });
    const november = await s.seed({ prescriptionDate: '2026-11-12', doctorName: 'Dr Mehta', medicines: [{ name: 'Metformin', dosage: '500 mg' }, lisinopril] });
    const december = await s.seed({ prescriptionDate: '2026-12-01', doctorName: 'Dr Rao', medicines: [{ name: 'Atorvastatin', dosage: '20 mg' }] });
    await s.seed({ prescriptionDate: '2026-11-01', doctorName: 'Dr Rao', medicines: [{ name: 'Lisinopril', dosage: '5 mg' }] }, bob);
    const conversation = await s.conversation();
    const history = async (filters: Record<string, unknown>) => {
      const view = await s.send(conversation, 'Show my medical history ' + JSON.stringify(filters));
      const { name, result } = received.at(-1)!; assert.equal(name, 'get_medical_history');
      return { view, ids: result.records.map((r: any) => r.id), result };
    };
    const medicine = await history({ medicine: 'lisinopril' });
    assert.deepEqual(medicine.ids, [november.id, october.id], 'case-insensitive medicine match, newest first, bob\'s excluded');
    assert.match(last(medicine.view), new RegExp(`Lisinopril 10 mg \\(prescription ${november.id}, document ${november.document_id}`));
    assert.deepEqual([...medicine.view.sources].sort(), [october.document_id, november.document_id].sort());
    assert.deepEqual((await history({ doctor: 'rao' })).ids, [december.id, october.id]);
    assert.deepEqual((await history({ fromDate: '2026-11-01', toDate: '2026-11-30' })).ids, [november.id]);
    assert.deepEqual((await history({ fromDate: '2026-11-12', toDate: '2026-12-01' })).ids, [december.id, november.id], 'date bounds are inclusive');
    assert.deepEqual((await history({ doctor: 'Rao', medicine: 'Atorvastatin' })).ids, [december.id]);
    const first = await history({ limit: 2 });
    assert.deepEqual(first.ids, [december.id, november.id]); assert.equal(first.result.hasMore, true); assert.match(last(first.view), /More records exist\.$/);
    const second = await history({ limit: 2, offset: 2 });
    assert.deepEqual(second.ids, [october.id]); assert.equal(second.result.hasMore, false); assert.doesNotMatch(last(second.view), /More records/);
    assert.deepEqual((await history({ offset: 3 })).ids, []);
    assert.equal(last((await history({ medicine: 'Warfarin' })).view), 'No documented history matches.');

    const shown = await s.send(conversation, 'Show prescription ' + november.id);
    const got = received.at(-1)!; assert.equal(got.name, 'get_prescription');
    assert.equal(got.result.id, november.id); assert.equal(got.result.version, 1); assert.equal(got.result.document_id, november.document_id);
    assert.equal(got.result.doctor_name, 'Dr Mehta');
    assert.equal(last(shown), `Prescription: Metformin 500 mg, Lisinopril 10 mg (prescription ${november.id}, document ${november.document_id}, version 1)`);
    assert.ok(shown.sources.includes(november.document_id));
    // An inverted range is rejected by the platform and reported as a failed lookup, not an empty history.
    const inverted = await s.send(conversation, 'Show my medical history ' + JSON.stringify({ fromDate: '2026-12-01', toDate: '2026-11-01' }));
    assert.equal(received.at(-1)!.result.reason, 'invalid_request'); assert.match(last(inverted), /did not complete/);
  }));

test('ownership: another user cannot read, change, delete or compare the records, nor approve the pending action', { skip }, () =>
  withStack(async (s, { received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), second = await s.seed({ medicines: [{ name: 'Metformin', dosage: '500 mg' }] });
    const aliceConversation = await s.conversation(), bobConversation = await s.conversation(bob);
    const toldBob = () => { const told = received.at(-1)!.result; assert.equal(told.error, 'tool_failed'); assert.equal(told.reason, 'not_found'); };

    const shown = await s.send(bobConversation, 'Show prescription ' + record.id, bob);
    toldBob(); assert.equal(last(shown), 'That prescription was not found in your records.'); assert.deepEqual(shown.sources, []);
    await s.send(bobConversation, `Compare prescription ${record.id} with ${second.id}`, bob); toldBob();
    const history = await s.send(bobConversation, 'Show my medical history {}', bob);
    assert.deepEqual(received.at(-1)!.result.records, []); assert.equal(last(history), 'No documented history matches.');
    assert.equal(last(await s.send(bobConversation, 'What dosage of Lisinopril is saved?', bob)), 'No saved prescription lists Lisinopril.');

    // Bob names Alice's record directly; the approval runs with Bob's credential and the platform refuses it.
    const update = await s.send(bobConversation, `Update prescription ${record.id} at version 1: set the dosage of Lisinopril to 99 mg`, bob);
    assert.equal((await s.approve(bobConversation, update.pending[0], {}, bob)).status, 200); toldBob();
    const removal = await s.send(bobConversation, `Delete prescription ${record.id} at version 1`, bob);
    const removed = await (await s.approve(bobConversation, removal.pending[0], {}, bob)).json(); toldBob();
    assert.equal(last(removed), 'That prescription was not found in your records.');
    const row = await s.row(record.id);
    assert.equal(row.version, 1); assert.equal(row.deleted_at, null); assert.equal(row.medicines[0].dosage, '10 mg');
    assert.deepEqual(await auditActions(s, record.id), ['create@1']);
    assert.ok(!(await s.audit(record.id)).some(a => a.owner_id === 'bob'));

    // Alice's pending action cannot be decided from Bob's account, through her conversation or his.
    const pending = (await s.send(aliceConversation, 'Correct the dosage of Lisinopril to 20 mg')).pending[0];
    const viaAlice = await s.approve(aliceConversation, pending, {}, bob);
    assert.equal(viaAlice.status, 404); assert.deepEqual(await viaAlice.json(), { error: 'conversation not found' });
    assert.equal((await s.approve(bobConversation, pending, {}, bob)).status, 409);
    assert.equal((await s.request(`/chat/conversations/${aliceConversation}/messages`, 'GET', undefined, bob)).status, 404);
    assert.equal((await s.row(record.id)).version, 1);
    const state = await (await s.request(`/chat/conversations/${aliceConversation}/messages`)).json();
    assert.equal(state.status, 'awaiting_approval'); assert.deepEqual(state.pending, [pending]);
  }));

test('duplicate save: saving the same document again returns the existing record instead of a second row', { skip }, () =>
  withStack(async (s, { received }) => {
    const documentId = await s.upload(), conversation = await s.conversation();
    const save = async (edit?: (args: any) => any) => {
      const { pending: [pending] } = await s.send(conversation, 'Save document ' + documentId);
      assert.equal(pending.tool, 'create_prescription'); assert.equal(pending.args.documentId, documentId);
      return (await s.approve(conversation, pending, edit ? { args: edit(pending.args) } : {})).json();
    };
    const first = await save(), saved = received.at(-1)!.result;
    assert.match(last(first), new RegExp(`^Saved prescription ${saved.id} for document ${documentId} \\(version 1\\)`));
    const second = await save();
    assert.equal(received.at(-1)!.result.id, saved.id, 'the existing record is returned');
    assert.equal(last(second), last(first));
    const rows = (await s.records.query<any>('SELECT * FROM prescriptions WHERE document_id=$1', [documentId])).rows;
    assert.equal(rows.length, 1); assert.equal(rows[0].version, 1);
    assert.deepEqual(await auditActions(s, saved.id), ['create@1'], 'no second create is audited');
    // A different record for the same document is refused, and the agent does not claim it was saved.
    const conflicting = await save(args => ({ ...args, medicines: [{ ...args.medicines[0], dosage: '5 mg' }] }));
    assert.equal(received.at(-1)!.result.reason, 'conflict');
    assert.match(last(conflicting), /nothing was saved/);
    assert.equal((await s.records.query('SELECT * FROM prescriptions')).rows.length, 1);
    assert.equal((await s.row(saved.id)).medicines[0].dosage, null);
  }));

test('invalid proposal: a placeholder in an update is never shown, the model is told and proposes a valid one', { skip }, () =>
  withStack(async (s, { used, received }) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const proposal = await s.send(conversation, 'Mark the frequency of Lisinopril as not documented');
    assert.deepEqual(used, ['search_prescriptions', 'update_prescription', 'update_prescription']);
    const invalid = received.find(r => r.result.error === 'invalid_proposal')!;
    assert.equal(invalid.name, 'update_prescription'); assert.match(invalid.result.message, /Not shown to the user/);
    assert.match(invalid.result.message, /medicines\.0\.frequency: Use null for a missing value/);
    // Only the corrected proposal reaches the reviewer.
    assert.equal(proposal.status, 'awaiting_approval'); assert.equal(proposal.pending.length, 1);
    assert.deepEqual(proposal.pending[0].args, { id: record.id, version: 1, medicines: [{ ...lisinopril, frequency: null }] });
    assert.ok(!JSON.stringify(proposal).includes('"None"'));
    assert.equal((await s.row(record.id)).version, 1, 'the invalid proposal wrote nothing');
    const view = await (await s.approve(conversation, proposal.pending[0])).json();
    const row = await s.row(record.id);
    assert.equal(row.medicines[0].frequency, null); assert.equal(row.version, 2);
    assert.deepEqual(await auditActions(s, record.id), ['create@1', 'update@2']);
    assert.equal(last(view), 'Updated: Lisinopril frequency is now not documented (version 2).');
    // A reviewer who types a placeholder into the card is refused too; nothing is sent.
    const again = await s.send(conversation, 'Correct the dosage of Lisinopril to 20 mg');
    const typed = { ...again.pending[0].args, medicines: [{ ...again.pending[0].args.medicines[0], dosage: 'N/A' }] };
    await s.approve(conversation, again.pending[0], { args: typed });
    assert.equal(received.at(-1)!.result.error, 'invalid_arguments'); assert.equal((await s.row(record.id)).version, 2);
  }));

const events = (body: string) => body.trim().split('\n\n').map(block => ({
  event: block.match(/^event: (.+)$/m)?.[1], data: JSON.parse(block.match(/^data: (.+)$/m)?.[1] || 'null') }));

test('SSE: a correction proposed and approved over event streams ends in result events equal to the JSON view', { skip }, () =>
  withStack(async (s) => {
    const record = await s.seed({ medicines: [lisinopril] }), conversation = await s.conversation();
    const stream = async (path: string, body: unknown) => {
      const response = await fetch(s.base + path, { method: 'POST', body: JSON.stringify(body),
        headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json', accept: 'text/event-stream' } });
      assert.equal(response.status, 200); assert.match(String(response.headers.get('content-type')), /text\/event-stream/);
      const list = events(await response.text());
      assert.deepEqual(list[0], { event: 'status', data: { status: 'running' } });
      assert.ok(!list.some(e => e.event === 'error'));
      assert.equal(list.filter(e => e.event === 'result').length, 1); assert.equal(list.at(-1)!.event, 'result');
      const json = await (await s.request(`/chat/conversations/${conversation}/messages`)).json();
      assert.deepEqual(list.at(-1)!.data, json, 'the streamed result is the persisted JSON view');
      return list;
    };
    const proposed = await stream('/chat/messages', { conversationId: conversation, requestId: randomUUID(), text: 'Correct the dosage of Lisinopril to 20 mg' });
    const proposal = proposed.at(-1)!.data;
    assert.equal(proposal.status, 'awaiting_approval'); assert.equal(proposal.pending[0].args.medicines[0].dosage, '20 mg');
    assert.ok(proposed.some(e => e.event === 'status' && e.data.tool === 'search_prescriptions'));
    assert.ok(!JSON.stringify(proposed.filter(e => e.event !== 'result')).includes('once daily'), 'tool results are not streamed');
    const pending = proposal.pending[0];
    const approved = await stream('/chat/approvals/' + conversation, { requestId: randomUUID(), callId: pending.callId, interruptId: pending.interruptId, approved: true });
    assert.ok(approved.some(e => e.event === 'status' && e.data.node === 'execute' && e.data.tool === 'update_prescription'));
    const result = approved.at(-1)!.data;
    assert.equal(result.status, 'completed'); assert.match(result.messages.at(-1).content, /Lisinopril is now 20 mg .*version 2/);
    const row = await s.row(record.id); assert.equal(row.medicines[0].dosage, '20 mg'); assert.equal(row.version, 2);
  }));
