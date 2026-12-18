// End-to-end smoke test of a running medical stack (scripts/stack.sh up):
// health of both APIs and the agent UI, upload of a synthetic prescription through the agent's upload proxy, document processing,
// a medical chat that proposes a save, approval, verification of the saved record, a search question, and deletion of the saved record.
//
// It runs as its own owner, smoke-test (the token in .stack/smoke-token that scripts/stack.sh up maps in both stacks), so it never
// writes into your records. The document API has no delete for documents, so the uploaded synthetic document, its search index and
// the conversation stay under smoke-test.
//
// Run: scripts/stack.sh smoke   or   SMOKE_TOKEN=... npm run smoke
// Settings: SMOKE_TOKEN (or the token in .stack/smoke-token), SMOKE_DOCUMENT_URL (http://127.0.0.1:3000), SMOKE_AGENT_URL (http://127.0.0.1:3001),
// SMOKE_UI_URL (http://127.0.0.1:8081; chat requests go through it, like the browser), SMOKE_DOCUMENT_TIMEOUT_MS (180000),
// SMOKE_CHAT_TIMEOUT_MS (150000), SMOKE_STRICT_MODEL=1 (treat model provider failures as failures).
//
// Exit codes: 0 when the infrastructure works, including when the model provider is unavailable (a 502/503/504 whose error names
// "AI model", such as an exhausted free quota); 1 on any other failure, including a 500; 2 on bad configuration. Every run ends
// with a RESULT line. The token is never printed.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Result = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';
// infra: the stack is broken. model: the model provider failed (quota, rate limit, key, model name). behavior: the model answered
// unexpectedly. cleanup: the smoke record could not be deleted (it stays under the smoke-test owner).
type Kind = 'infra' | 'model' | 'behavior' | 'cleanup';
type Row = { check: string, result: Result, detail: string, kind?: Kind };
class CheckFailure extends Error { constructor(message: string, public kind: Kind = 'infra') { super(message); } }

const env = process.env;
const trim = (url: string) => url.replace(/\/+$/, '');
const documentUrl = trim(env.SMOKE_DOCUMENT_URL || 'http://127.0.0.1:3000');
const agentUrl = trim(env.SMOKE_AGENT_URL || 'http://127.0.0.1:3001');
const uiUrl = trim(env.SMOKE_UI_URL || 'http://127.0.0.1:8081');
const documentTimeout = Number(env.SMOKE_DOCUMENT_TIMEOUT_MS || 180000);
const chatTimeout = Number(env.SMOKE_CHAT_TIMEOUT_MS || 150000);
const pollInterval = Number(env.SMOKE_POLL_INTERVAL_MS || 2000);
const strictModel = env.SMOKE_STRICT_MODEL === '1';
const fixture = new URL('./fixtures/synthetic-prescription.png', import.meta.url);

async function loadToken(): Promise<string> {
  if (env.SMOKE_TOKEN?.trim()) return env.SMOKE_TOKEN.trim();
  const file = fileURLToPath(new URL('../.stack/smoke-token', import.meta.url));
  if (existsSync(file)) return (await readFile(file, 'utf8')).trim();
  throw new CheckFailure('No smoke test token (.stack/smoke-token). Run scripts/stack.sh up first, or set SMOKE_TOKEN to a token from API_TOKENS '
    + '(use a token of its own: the smoke test saves and deletes a record as that owner).');
}

const rows: Row[] = [];
let modelQuota = false;
const short = (text: string, max = 110) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? flat.slice(0, max - 1) + '…' : flat; };

async function http(url: string, init: RequestInit & { timeout?: number } = {}) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeout ?? 15000) });
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body, text };
  } catch (error) {
    const cause = (error as { cause?: { code?: string, message?: string, errors?: { code?: string }[] } }).cause;
    const reason = (error as Error).name === 'TimeoutError' ? 'timed out' : cause?.code || cause?.errors?.[0]?.code || cause?.message || (error as Error).message;
    throw new CheckFailure(`no response from ${url} (${reason})`);
  }
}

// Chat responses: the agent API reports model provider failures (quota, rate limit, rejected key, unknown model, timeout,
// unreachable provider) as 502, 503 or 504 with an error naming "AI model". Only those are model warnings. Anything else,
// including a 500 "internal error", is a bug in the stack and fails the run.
export function chatError(step: string, status: number, body: unknown): CheckFailure {
  const error = (body as { error?: unknown } | null)?.error;
  const message = typeof error === 'string' ? error : typeof body === 'string' ? short(body, 80) : '';
  if ((status === 502 || status === 503 || status === 504) && typeof error === 'string' && /\bAI model\b/.test(error)) {
    if (/usage limit|busy/i.test(error)) modelQuota = true;
    return new CheckFailure(`HTTP ${status}: ${short(error, 160)}`, 'model');
  }
  if (status === 401) return new CheckFailure(`${step}: HTTP 401, the token is not accepted. Run scripts/stack.sh up to resync API_TOKENS.`);
  return new CheckFailure(`${step}: HTTP ${status}${message ? ': ' + message : ''}${status >= 500 ? '. This is not a model provider failure; check: scripts/stack.sh logs api' : ''}`);
}

type Prescription = { id: string, version: number, document_id?: string, documentId?: string };

export async function main(): Promise<number> {
  let token: string;
  try { token = await loadToken(); } catch (error) {
    console.log(`RESULT: FAIL (the smoke test did not run: ${(error as Error).message})`);
    return 2;
  }
  const auth = { authorization: `Bearer ${token}` };
  const json = { ...auth, 'content-type': 'application/json' };
  let modelProblem = '';

  // Runs one check. Model failures skip the remaining model checks but never fail the run (unless SMOKE_STRICT_MODEL=1).
  async function check(name: string, run: () => Promise<string>, needsModel = false): Promise<boolean> {
    if (needsModel && modelProblem) { rows.push({ check: name, result: 'SKIP', detail: 'model unavailable (see above)' }); return false; }
    try { rows.push({ check: name, result: 'PASS', detail: short(await run()) }); return true; }
    catch (error) {
      const failure = error instanceof CheckFailure ? error : new CheckFailure((error as Error).message);
      if (failure.kind === 'model') modelProblem ||= failure.message;
      const result: Result = failure.kind === 'infra' || (strictModel && failure.kind !== 'cleanup') ? 'FAIL' : 'WARN';
      rows.push({ check: name, result, detail: short(failure.message, 220), kind: failure.kind });
      return false;
    }
  }

  await check('Document API health', async () => {
    const r = await http(`${documentUrl}/health`); if (r.status !== 200) throw new CheckFailure(`${documentUrl}/health returned HTTP ${r.status}`);
    return `${documentUrl}/health ok`;
  });
  await check('Agent API health', async () => {
    const r = await http(`${agentUrl}/health`); if (r.status !== 200) throw new CheckFailure(`${agentUrl}/health returned HTTP ${r.status}`);
    return `${agentUrl}/health ok`;
  });
  const uiOk = await check('Agent UI', async () => {
    const r = await http(`${uiUrl}/`); if (r.status !== 200 || !/<div id="root"/.test(r.text)) throw new CheckFailure(`${uiUrl}/ returned HTTP ${r.status} without the app page`);
    return `${uiUrl}/ serves the app`;
  });
  // Chat calls go through the UI origin (its /chat proxy), exactly like the browser. If the UI is down, use the API directly.
  const chatBase = uiOk ? uiUrl : agentUrl;
  const authOk = await check('Token accepted', async () => {
    const r = await http(`${chatBase}/chat/conversations`, { headers: auth });
    if (r.status === 401) throw new CheckFailure('the agent API rejected the token (HTTP 401). Run scripts/stack.sh up to resync API_TOKENS.');
    if (r.status !== 200) throw new CheckFailure(`GET /chat/conversations returned HTTP ${r.status}${r.body?.error ? ': ' + r.body.error : ''}`);
    const direct = await http(`${documentUrl}/api/v1/prescriptions?limit=1`, { headers: auth });
    if (direct.status === 401) throw new CheckFailure('the document API rejected the token (HTTP 401): API_TOKENS differ between the stacks. Run scripts/stack.sh up.');
    if (direct.status !== 200) throw new CheckFailure(`document API GET /api/v1/prescriptions returned HTTP ${direct.status}`);
    return `agent (via ${uiOk ? 'UI proxy' : 'API'}) and document API accept it`;
  });

  let documentId = '';
  if (authOk) await check('Upload via agent proxy', async () => {
    const form = new FormData();
    form.append('file', new Blob([await readFile(fixture)], { type: 'image/png' }), 'synthetic-prescription.png');
    const r = await http(`${chatBase}/chat/documents`, { method: 'POST', headers: auth, body: form, timeout: 60000 });
    if (r.status === 401) throw new CheckFailure('the document API rejected the forwarded token (HTTP 401): API_TOKENS differ between the stacks.');
    if (r.status === 502) throw new CheckFailure('the agent cannot reach the document API (HTTP 502). Check DOCUMENT_API_URL in .stack/agent.env and that the document API is up.');
    if (r.status !== 202 || typeof r.body?.id !== 'string') throw new CheckFailure(`POST /chat/documents returned HTTP ${r.status}${r.body?.error ? ': ' + r.body.error : ''}`);
    documentId = r.body.id;
    return `document ${documentId} ${r.body.status || 'queued'}`;
  });

  let processed = false;
  if (documentId) processed = await check('Document processing', async () => {
    const deadline = Date.now() + documentTimeout, started = Date.now();
    let status = '';
    while (Date.now() < deadline) {
      const r = await http(`${chatBase}/chat/documents/${documentId}`, { headers: auth });
      if (r.status !== 200) throw new CheckFailure(`GET /chat/documents/${documentId} returned HTTP ${r.status}`);
      status = r.body.status;
      if (status === 'completed') return `completed in ${Math.round((Date.now() - started) / 1000)}s${r.body.result?.documentType ? ' as ' + r.body.result.documentType : ''}`;
      if (status === 'failed') throw new CheckFailure(`processing failed: ${r.body.error || 'no error message'}. Check: scripts/stack.sh logs worker`);
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }
    throw new CheckFailure(`still "${status}" after ${documentTimeout / 1000}s. Check: scripts/stack.sh logs worker  and  scripts/stack.sh logs ocr-service`);
  });

  let conversationId = '';
  if (authOk) await check('Create conversation', async () => {
    const r = await http(`${chatBase}/chat/conversations`, { method: 'POST', headers: json, body: JSON.stringify({ agent: 'medical' }) });
    if (r.status !== 201 || typeof r.body?.id !== 'string') throw new CheckFailure(`POST /chat/conversations returned HTTP ${r.status}${r.body?.error ? ': ' + r.body.error : ''}`);
    conversationId = r.body.id;
    return `conversation ${conversationId}`;
  });

  const send = async (step: string, path: string, body: unknown) => {
    const r = await http(`${chatBase}${path}`, { method: 'POST', headers: json, body: JSON.stringify(body), timeout: chatTimeout });
    if (r.status !== 200) throw chatError(step, r.status, r.body);
    return r.body as { status: string, messages: { role: string, content: string }[], pending: { tool: string, callId: string, interruptId: string, args: Record<string, unknown> }[] };
  };
  const lastAnswer = (view: { messages: { role: string, content: string }[] }) => view.messages.filter(m => m.role === 'assistant').at(-1)?.content || '';

  let proposal: Awaited<ReturnType<typeof send>> | undefined;
  if (conversationId && processed) await check('Agent proposes save', async () => {
    proposal = await send('save request', '/chat/messages', { conversationId, requestId: randomUUID(),
      text: `Save the prescription from document ${documentId}. Read it first, then propose the record for my approval.` });
    if (proposal.status === 'awaiting_approval' && proposal.pending[0]?.tool === 'create_prescription') {
      const medicines = Array.isArray(proposal.pending[0].args.medicines) ? proposal.pending[0].args.medicines as { name?: string }[] : [];
      return `create_prescription proposed: ${medicines.map(m => m.name).join(', ') || 'no medicines'}`;
    }
    const pendingTool = proposal.pending[0]?.tool, answerView = proposal;
    proposal = undefined;
    throw new CheckFailure(pendingTool ? `the model proposed ${pendingTool} instead of create_prescription` : `the model answered without proposing a save: ${lastAnswer(answerView!)}`, 'behavior');
  }, true);

  // The saved record for this document, looked up page by page (the API has no document filter; the smoke owner has few records).
  const findPrescription = async (id: string): Promise<Prescription | undefined> => {
    for (let offset = 0, page = 0; page < 100; page++) {
      const r = await http(`${documentUrl}/api/v1/prescriptions?limit=100&offset=${offset}`, { headers: auth });
      if (r.status !== 200) throw new CheckFailure(`document API GET /api/v1/prescriptions returned HTTP ${r.status}`);
      const records: Prescription[] = Array.isArray(r.body?.records) ? r.body.records : [];
      const found = records.find(row => (row.document_id ?? row.documentId) === id);
      if (found || !r.body?.hasMore || !records.length) return found;
      offset += records.length;
    }
    return undefined;
  };

  let savedRecord: Prescription | undefined;
  if (proposal) await check('Approve and save', async () => {
    const pending = proposal!.pending[0];
    const saved = await send('approval', '/chat/approvals/' + conversationId,
      { requestId: randomUUID(), callId: pending.callId, interruptId: pending.interruptId, approved: true, args: pending.args });
    const record = await findPrescription(documentId);
    if (!record) throw new CheckFailure(`approval returned ${saved.status}, but no prescription for this document is stored in the document platform. Agent said: ${lastAnswer(saved) || '(nothing)'}`);
    savedRecord = record;
    return `saved prescription ${record.id}; agent: ${saved.status === 'completed' ? lastAnswer(saved) || '(no text)' : saved.status}`;
  }, true);
  else if (conversationId && processed && !modelProblem) rows.push({ check: 'Approve and save', result: 'SKIP', detail: 'nothing to approve' });

  if (conversationId) await check('Search question', async () => {
    const answer = await send('search question', '/chat/messages', { conversationId, requestId: randomUUID(), text: 'Which medicines are in my saved prescriptions?' });
    if (answer.status === 'awaiting_approval') throw new CheckFailure('the model proposed a change instead of answering', 'behavior');
    const text = lastAnswer(answer);
    if (!text) throw new CheckFailure('the agent returned no answer text', 'model');
    return text;
  }, true);

  // Delete the record this run saved, directly in the document API as the smoke owner (deletes through the agent need approval).
  if (savedRecord) await check('Delete smoke record', async () => {
    const current = await http(`${documentUrl}/api/v1/prescriptions/${savedRecord!.id}`, { headers: auth });
    if (current.status !== 200 || !Number.isSafeInteger(current.body?.version)) throw new CheckFailure(`GET /api/v1/prescriptions/${savedRecord!.id} returned HTTP ${current.status}`, 'cleanup');
    const r = await http(`${documentUrl}/api/v1/prescriptions/${savedRecord!.id}`, { method: 'DELETE', headers: json, body: JSON.stringify({ version: current.body.version, confirm: true }) });
    if (r.status !== 204) throw new CheckFailure(`DELETE /api/v1/prescriptions/${savedRecord!.id} returned HTTP ${r.status}; the record stays under the smoke-test owner`, 'cleanup');
    return `deleted prescription ${savedRecord!.id}`;
  });

  // Report.
  const width = Math.max(...rows.map(row => row.check.length));
  console.log('\nMedical stack smoke test');
  console.log(`  document API ${documentUrl}   agent API ${agentUrl}   agent UI ${uiUrl}\n`);
  for (const row of rows) console.log(`  ${row.result.padEnd(4)}  ${row.check.padEnd(width)}  ${row.detail}`);
  console.log('\n  Test data: everything runs as the owner of the smoke token (smoke-test with scripts/stack.sh), never as you. The saved prescription is');
  console.log('  deleted at the end; the uploaded synthetic document, its search index and the conversation stay under that owner (no delete API).');
  const failed = rows.filter(row => row.result === 'FAIL');
  console.log('');
  if (failed.length) {
    console.log(`RESULT: FAIL (${failed.length} check${failed.length === 1 ? '' : 's'} failed). See the details above; scripts/stack.sh status and scripts/stack.sh logs help.`);
    return 1;
  }
  if (modelProblem) {
    console.log(`RESULT: PASS WITH WARNINGS: infrastructure OK, ${modelQuota ? 'model quota exhausted or rate limited' : 'model provider unavailable'}.`);
    console.log('  The model checks could not run. Fix: wait for the daily free quota to reset, add OpenRouter credits, or set');
    console.log('  OPENROUTER_MODEL to another :free model in .env, then run scripts/stack.sh up and scripts/stack.sh smoke again.');
    return 0;
  }
  if (rows.some(row => row.result === 'WARN')) { console.log('RESULT: PASS WITH WARNINGS (infrastructure OK; see the WARN rows above).'); return 0; }
  console.log('RESULT: PASS (all checks passed).');
  return 0;
}

// Compare real paths: node reports this module's real path, while argv[1] keeps symlinks (macOS /tmp and /var are symlinks).
function isMain(): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) {
  try { process.exitCode = await main(); }
  catch (error) {
    console.log(`\nRESULT: FAIL (the smoke test stopped: ${(error as Error).message})`);
    process.exitCode = 1;
  }
}
