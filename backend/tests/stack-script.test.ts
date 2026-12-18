import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/stack.sh with a fake `docker` on PATH: checks the exact Compose commands, the generated env files, token handling,
// that .env keeps every byte except API_TOKENS, and that no secret value is printed. Runs under /bin/bash (3.2 on macOS).
const repo = fileURLToPath(new URL('../..', import.meta.url));
const KEY = 'sk-or-v1-SENTINEL-openrouter-key-0123456789abcdef';
const OTHER_TOKEN = 'u'.repeat(40);
const ENV = [
  'PORT=3001',
  'DOCUMENT_API_URL=http://localhost:3000/api/v1/',
  '# a comment with = sign',
  `API_TOKENS={"${OTHER_TOKEN}":"someone"}`,
  `OPENROUTER_API_KEY=${KEY}`,
  'OPENROUTER_MODEL=openai/gpt-4o-mini',
  'LLM_PROVIDER=openrouter',
  'OPENAI_API_KEY=',
  'AGENT_SHARED_SECRET=',
  'LANGSMITH_TRACING=false',
  'NO_TRAILING=kept',
].join('\n'); // deliberately no trailing newline

const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "docker $*" >> "$FAKE_DOCKER_LOG"
# The script must not pass shell exports of these to Compose (they would override the generated env files).
if [ -n "\${API_TOKENS+x}\${DOCUMENT_API_URL+x}" ]; then echo "LEAKED shell API_TOKENS/DOCUMENT_API_URL" >> "$FAKE_DOCKER_LOG"; fi
case "$1 $2" in
  "compose version") echo "\${FAKE_COMPOSE_VERSION:-2.40.0}" ;;
esac
exit 0
`;

type Run = { code: number, stdout: string, stderr: string };
function run(script: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise(resolve => execFile('/bin/bash', [script, ...args], { env, timeout: 60000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })));
}

async function setup(options: { docEnv?: string, openRouterDoc?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'stack-script-'));
  const root = join(dir, 'agentic-ai-platform'), doc = join(dir, 'ai-document-intelligence-platform'), bin = join(dir, 'bin');
  await mkdir(join(root, 'scripts'), { recursive: true }); await mkdir(join(doc, 'apps/llm-service/app'), { recursive: true }); await mkdir(bin);
  for (const name of ['stack.sh', 'stack-env.mjs']) await copyFile(join(repo, 'scripts', name), join(root, 'scripts', name));
  await writeFile(join(root, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(root, '.env'), ENV, { mode: 0o600 });
  await writeFile(join(doc, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(doc, 'apps/llm-service/app/main.py'), options.openRouterDoc ? "PROVIDERS = ('openrouter',)\n" : "PROVIDERS = ('gemini',)\n");
  if (options.docEnv !== undefined) await writeFile(join(doc, '.env'), options.docEnv);
  await writeFile(join(bin, 'docker'), FAKE_DOCKER); await chmod(join(bin, 'docker'), 0o755);
  return { dir, root, doc, bin, log: join(dir, 'docker.log'), script: join(root, 'scripts', 'stack.sh') };
}

async function healthServer(): Promise<{ server: Server, url: string }> {
  const server = createServer((req, res) => {
    if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end('{"status":"ok"}'); return; }
    res.end('<!doctype html><div id="root"></div>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('no server');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

const baseEnv = (s: Awaited<ReturnType<typeof setup>>, url: string, extra: Record<string, string> = {}) => ({
  PATH: `${s.bin}:${process.env.PATH}`, HOME: s.dir, FAKE_DOCKER_LOG: s.log, STACK_WAIT_SECONDS: '5',
  STACK_DOC_URL: url, STACK_DOC_UI_URL: url, STACK_AGENT_URL: url, STACK_UI_URL: url,
  // Shell exports that must not leak into the stack: stack.sh owns these two.
  API_TOKENS: '{"shell-token-that-must-be-ignored-0000000000":"x"}', DOCUMENT_API_URL: 'http://localhost:3000/api/v1/', ...extra,
});

test('stack.sh up: compose commands, shared token, env files, .env preserved except API_TOKENS, no secrets printed', async () => {
  const s = await setup({ docEnv: 'GEMINI_API_KEY=doc-own-gemini-key\nOPENROUTER_MODEL=doc/own-model:free\n' });
  const { server, url } = await healthServer();
  try {
    const first = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(first.code, 0, first.stderr + first.stdout);
    const output = first.stdout + first.stderr;
    assert.ok(!output.includes(KEY), 'the OpenRouter key must never be printed');
    assert.ok(!output.includes('doc-own-gemini-key'));
    assert.match(output, /WARNING: OPENROUTER_MODEL is "openai\/gpt-4o-mini", a paid model/);
    assert.match(output, /nvidia\/nemotron-3-ultra-550b-a55b:free/);
    assert.match(output, /no OpenRouter support yet/);

    const token = (await readFile(join(s.root, '.stack/token'), 'utf8')).trim();
    assert.match(token, /^[A-Za-z0-9_-]{48}$/);
    assert.equal((await stat(join(s.root, '.stack/token'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(s.root, '.stack'))).mode & 0o777, 0o700);
    assert.ok(output.includes(token), 'up prints the token to paste');
    assert.ok(output.includes(`Medical agent UI:      ${url}`));

    // .env: identical except the API_TOKENS line, which keeps the other token and adds the stack token.
    const env = await readFile(join(s.root, '.env'), 'utf8');
    const tokens = { [OTHER_TOKEN]: 'someone', [token]: 'local-user' };
    assert.equal(env, ENV.replace(/^API_TOKENS=.*$/m, `API_TOKENS='${JSON.stringify(tokens)}'`));
    assert.equal((await stat(join(s.root, '.env'))).mode & 0o777, 0o600);

    const agentEnv = await readFile(join(s.root, '.stack/agent.env'), 'utf8');
    assert.ok(agentEnv.includes(`\nAPI_TOKENS='${JSON.stringify(tokens)}'\n`));
    assert.match(agentEnv, /^DOCUMENT_API_URL='http:\/\/host\.docker\.internal:3000\/api\/v1\/'$/m);
    const docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.ok(docEnv.includes(`API_TOKENS='${JSON.stringify(tokens)}'`));
    assert.ok(docEnv.includes(`OPENROUTER_API_KEY='${KEY}'`), 'model key forwarded to the document platform');
    assert.ok(!docEnv.includes('OPENROUTER_MODEL'), 'the document platform .env value wins');
    assert.ok(!docEnv.includes('OPENAI_API_KEY'), 'empty values are not forwarded');
    assert.ok(!docEnv.includes('AI_PROVIDER'), 'openrouter is not mapped when the document platform lacks support');
    for (const file of ['agent.env', 'document-platform.env']) assert.equal((await stat(join(s.root, '.stack', file))).mode & 0o777, 0o600);

    const log = (await readFile(s.log, 'utf8')).trim().split('\n');
    const docCompose = `docker compose --env-file ${s.doc}/.env --env-file ${s.root}/.stack/document-platform.env --project-directory ${s.doc} -f ${s.doc}/docker-compose.yml`;
    const agentCompose = `docker compose --env-file ${s.root}/.env --env-file ${s.root}/.stack/agent.env --project-directory ${s.root} -f ${s.root}/docker-compose.yml`;
    assert.deepEqual(log, ['docker compose version --short', 'docker info', `${docCompose} up -d --build`, `${agentCompose} up -d --build`]);

    // Re-running keeps the token and does not rewrite .env.
    const before = await stat(join(s.root, '.env'));
    const second = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(second.code, 0, second.stderr);
    assert.equal((await readFile(join(s.root, '.stack/token'), 'utf8')).trim(), token);
    assert.equal(await readFile(join(s.root, '.env'), 'utf8'), env);
    assert.equal((await stat(join(s.root, '.env'))).mtimeMs, before.mtimeMs);
    assert.doesNotMatch(second.stdout, /Updated API_TOKENS|Created a new access token/);

    // token, down, status, logs.
    await writeFile(s.log, '');
    const printed = await run(s.script, ['token'], baseEnv(s, url));
    assert.equal(printed.stdout, token + '\n');
    assert.equal((await run(s.script, ['down'], baseEnv(s, url))).code, 0);
    assert.equal((await run(s.script, ['down', '--volumes'], baseEnv(s, url))).code, 0);
    const status = await run(s.script, ['status'], baseEnv(s, url));
    assert.equal(status.code, 0); assert.match(status.stdout, /ok {4}agent API/);
    for (const target of [[], ['api'], ['doc:api'], ['worker'], ['agent', '-f'], ['agent:frontend']]) assert.equal((await run(s.script, ['logs', ...target], baseEnv(s, url))).code, 0);
    const calls = (await readFile(s.log, 'utf8')).trim().split('\n').filter(line => line.startsWith('docker compose --'));
    assert.deepEqual(calls, [
      `${agentCompose} down`, `${docCompose} down`,
      `${agentCompose} down --volumes`, `${docCompose} down --volumes`,
      `${docCompose} ps`, `${agentCompose} ps`,
      `${docCompose} logs --tail 100`, `${agentCompose} logs --tail 100`,
      `${agentCompose} logs --tail 200 api`,
      `${docCompose} logs --tail 200 api`,
      `${docCompose} logs --tail 200 worker`,
      `${agentCompose} logs --tail 200 -f`,
      `${agentCompose} logs --tail 200 frontend`,
    ]);
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh up: OpenRouter mapping, :free model, no API_TOKENS line, no document .env', async () => {
  const s = await setup({ openRouterDoc: true });
  const { server, url } = await healthServer();
  try {
    await writeFile(join(s.root, '.env'), `OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free\nLLM_PROVIDER=openrouter\n`);
    const result = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout, /WARNING: OPENROUTER_MODEL/);
    const token = (await readFile(join(s.root, '.stack/token'), 'utf8')).trim();
    assert.equal(await readFile(join(s.root, '.env'), 'utf8'),
      `OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free\nLLM_PROVIDER=openrouter\nAPI_TOKENS='{"${token}":"local-user"}'\n`);
    const docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.match(docEnv, /^AI_PROVIDER='openrouter'$/m);
    assert.match(docEnv, /^OPENROUTER_MODEL='nvidia\/nemotron-3\.5-lightning:free'$/m);
    const log = await readFile(s.log, 'utf8');
    assert.ok(log.includes(`docker compose --env-file ${s.root}/.stack/document-platform.env --project-directory ${s.doc}`), 'no document .env flag when it has none');
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh: clear errors for missing docker, missing document platform, missing model key, unhealthy service', async () => {
  const s = await setup();
  const { server, url } = await healthServer();
  try {
    const noDocker = await run(s.script, ['up'], baseEnv(s, url, { DOCKER: 'docker-not-installed-here' }));
    assert.equal(noDocker.code, 1); assert.match(noDocker.stderr, /docker was not found on PATH[\s\S]*Docker Desktop/);

    const oldCompose = await run(s.script, ['up'], baseEnv(s, url, { FAKE_COMPOSE_VERSION: 'v2.12.2' }));
    assert.equal(oldCompose.code, 1); assert.match(oldCompose.stderr, /Docker Compose 2\.12 is too old/);

    const noDoc = await run(s.script, ['up'], baseEnv(s, url, { DOCUMENT_PLATFORM_PATH: join(s.dir, 'missing') }));
    assert.equal(noDoc.code, 1); assert.match(noDoc.stderr, /document platform not found[\s\S]*DOCUMENT_PLATFORM_PATH/);

    const noToken = await run(s.script, ['token'], baseEnv(s, url));
    assert.equal(noToken.code, 1); assert.match(noToken.stderr, /Run: scripts\/stack.sh up/);

    await writeFile(join(s.root, '.env'), 'OPENROUTER_API_KEY=\nAPI_TOKENS={}\n');
    const noKey = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(noKey.code, 1); assert.match(noKey.stderr, /No model key in \.env/);
    assert.equal(await readFile(join(s.root, '.env'), 'utf8'), 'OPENROUTER_API_KEY=\nAPI_TOKENS={}\n', '.env untouched on error');

    await writeFile(join(s.root, '.env'), `OPENROUTER_API_KEY=${KEY}\n`);
    const unhealthy = await run(s.script, ['up'], baseEnv(s, 'http://127.0.0.1:59999', { STACK_WAIT_SECONDS: '1' }));
    assert.equal(unhealthy.code, 1);
    assert.match(unhealthy.stdout, /document API did not become healthy within 1s/);
    assert.ok(!(unhealthy.stdout + unhealthy.stderr).includes(KEY));
    assert.match(await readFile(s.log, 'utf8'), /document-platform\.env .* logs --tail 60 api/);

    const unknown = await run(s.script, ['bogus'], baseEnv(s, url));
    assert.equal(unknown.code, 2); assert.match(unknown.stderr, /scripts\/stack.sh up/);
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});
