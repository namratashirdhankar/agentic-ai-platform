import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/stack.sh with a fake `docker` on PATH: checks the exact Compose commands, the generated env files, token handling,
// that .env keeps every byte except API_TOKENS, and that no secret value is printed. Runs under /bin/bash (3.2 on macOS), in
// directories whose paths contain spaces and (on macOS, where tmpdir() is under the /var symlink) symlinks.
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

// Shell exports that must never reach Compose: stack.sh owns API_TOKENS and DOCUMENT_API_URL, and a local dev shell's database,
// queue, upload, service URLs, port and Compose project settings would break or merge the stacks.
const LEAKY = ['API_TOKENS', 'DOCUMENT_API_URL', 'DATABASE_URL', 'REDIS_URL', 'UPLOAD_DIR', 'OCR_URL', 'LLM_URL', 'PORT', 'COMPOSE_PROJECT_NAME', 'COMPOSE_FILE'];
const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "docker $*" >> "$FAKE_DOCKER_LOG"
for name in ${LEAKY.join(' ')}; do
  if env | grep -q "^$name="; then echo "LEAKED $name" >> "$FAKE_DOCKER_LOG"; fi
done
case "$1 $2" in
  "compose version") echo "\${FAKE_COMPOSE_VERSION:-2.40.0}" ;;
esac
# Containers left by an earlier stack.sh under the old project names (FAKE_LEGACY_PROJECTS).
if [ "$1 $2" = "compose -p" ]; then
  for name in \${FAKE_LEGACY_PROJECTS:-}; do
    if [ "$3" = "$name" ]; then case "$*" in *" ps -a -q") echo "legacy-container-id" ;; esac; fi
  done
fi
exit 0
`;

type Run = { code: number, stdout: string, stderr: string };
function run(script: string, args: string[], env: Record<string, string>, cwd?: string): Promise<Run> {
  return new Promise(resolve => execFile('/bin/bash', [script, ...args], { env, cwd, timeout: 60000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })));
}

async function setup(options: { docEnv?: string, openRouterDoc?: boolean, smoke?: boolean } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'stack script ')));
  const root = join(dir, 'agentic-ai-platform'), doc = join(dir, 'ai-document-intelligence-platform'), bin = join(dir, 'bin');
  await mkdir(join(root, 'scripts'), { recursive: true }); await mkdir(join(doc, 'apps/llm-service/app'), { recursive: true }); await mkdir(bin);
  for (const name of ['stack.sh', 'stack-env.mjs']) await copyFile(join(repo, 'scripts', name), join(root, 'scripts', name));
  if (options.smoke) {
    await copyFile(join(repo, 'scripts/smoke.ts'), join(root, 'scripts/smoke.ts'));
    await mkdir(join(root, 'scripts/fixtures'));
    await copyFile(join(repo, 'scripts/fixtures/synthetic-prescription.png'), join(root, 'scripts/fixtures/synthetic-prescription.png'));
    await symlink(join(repo, 'node_modules'), join(root, 'node_modules'));
    await copyFile(join(repo, 'package.json'), join(root, 'package.json')); // "type": "module", as in the repository
  }
  await writeFile(join(root, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(root, '.env'), ENV, { mode: 0o600 });
  await writeFile(join(doc, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(doc, 'apps/llm-service/app/main.py'), options.openRouterDoc ? "PROVIDERS = ('openrouter',)\n" : "PROVIDERS = ('gemini',)\n");
  if (options.docEnv !== undefined) await writeFile(join(doc, '.env'), options.docEnv);
  await writeFile(join(bin, 'docker'), FAKE_DOCKER); await chmod(join(bin, 'docker'), 0o755);
  return { dir, root, doc, bin, log: join(dir, 'docker.log'), script: join(root, 'scripts', 'stack.sh') };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('no server');
  return `http://127.0.0.1:${address.port}`;
}
async function healthServer(): Promise<{ server: Server, url: string }> {
  const server = createServer((req, res) => {
    if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end('{"status":"ok"}'); return; }
    res.end('<!doctype html><div id="root"></div>');
  });
  return { server, url: await listen(server) };
}

const baseEnv = (s: Setup, url: string, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: `${s.bin}:${process.env.PATH}`, HOME: s.dir, FAKE_DOCKER_LOG: s.log, STACK_WAIT_SECONDS: '5',
  STACK_DOC_URL: url, STACK_DOC_UI_URL: url, STACK_AGENT_URL: url, STACK_UI_URL: url,
  API_TOKENS: '{"shell-token-that-must-be-ignored-0000000000":"x"}', DOCUMENT_API_URL: 'http://localhost:3000/api/v1/',
  DATABASE_URL: 'postgresql://dev:dev@127.0.0.1:5432/dev', REDIS_URL: 'redis://127.0.0.1:6379', UPLOAD_DIR: '/tmp/dev-uploads',
  OCR_URL: 'http://127.0.0.1:8000', LLM_URL: 'http://127.0.0.1:8001', PORT: '4000', COMPOSE_PROJECT_NAME: 'shared', COMPOSE_FILE: 'other.yml', ...extra,
});
const tokenOf = async (s: Setup, name = 'token') => (await readFile(join(s.root, '.stack', name), 'utf8')).trim();
const backups = async (s: Setup) => (await readdir(join(s.root, '.stack'))).filter(name => name.startsWith('env-backup-'));
const mode = async (path: string) => (await stat(path)).mode & 0o777;
const commands = (s: Setup) => ({
  doc: `docker compose --env-file ${s.doc}/.env --env-file ${s.root}/.stack/document-platform.env -p medical-docs --project-directory ${s.doc} -f ${s.doc}/docker-compose.yml`,
  docNoEnv: `docker compose --env-file ${s.root}/.stack/document-platform.env -p medical-docs --project-directory ${s.doc} -f ${s.doc}/docker-compose.yml`,
  agent: `docker compose --env-file ${s.root}/.env --env-file ${s.root}/.stack/agent.env -p medical-agent --project-directory ${s.root} -f ${s.root}/docker-compose.yml`,
  legacyDoc: `docker compose -p ai-document-intelligence-platform --project-directory ${s.doc} -f ${s.doc}/docker-compose.yml`,
  legacyAgent: `docker compose -p agentic-ai-platform --project-directory ${s.root} -f ${s.root}/docker-compose.yml`,
});

test('stack.sh up: compose commands, project names, tokens, env files, .env preserved except API_TOKENS, no leaks, no secrets printed', async () => {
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

    const token = await tokenOf(s), smokeToken = await tokenOf(s, 'smoke-token');
    assert.match(token, /^[A-Za-z0-9_-]{48}$/); assert.match(smokeToken, /^[A-Za-z0-9_-]{48}$/); assert.notEqual(token, smokeToken);
    for (const name of ['token', 'smoke-token']) assert.equal(await mode(join(s.root, '.stack', name)), 0o600);
    assert.equal(await mode(join(s.root, '.stack')), 0o700);
    assert.ok(output.includes(token), 'up prints the token to paste');
    assert.ok(!output.includes(smokeToken), 'the smoke token is not printed');
    assert.ok(output.includes(`Medical agent UI:      ${url}`));

    // .env: identical except the API_TOKENS line, which keeps the other token and adds yours (not the smoke token).
    const env = await readFile(join(s.root, '.env'), 'utf8');
    assert.equal(env, ENV.replace(/^API_TOKENS=.*$/m, `API_TOKENS='${JSON.stringify({ [OTHER_TOKEN]: 'someone', [token]: 'local-user' })}'`));
    assert.equal(await mode(join(s.root, '.env')), 0o600);
    // A backup of the original .env, private, written before the change.
    const [backup, ...more] = await backups(s);
    assert.equal(more.length, 0); assert.match(backup, /^env-backup-\d{4}-\d\d-\d\dT[\d-]+Z$/);
    assert.equal(await readFile(join(s.root, '.stack', backup), 'utf8'), ENV);
    assert.equal(await mode(join(s.root, '.stack', backup)), 0o600);
    assert.match(first.stdout, /Backup: .*env-backup-/);

    // Both stacks: your token as local-user and the smoke token as smoke-test.
    const tokens = { [OTHER_TOKEN]: 'someone', [token]: 'local-user', [smokeToken]: 'smoke-test' };
    const agentEnv = await readFile(join(s.root, '.stack/agent.env'), 'utf8');
    assert.ok(agentEnv.includes(`\nAPI_TOKENS='${JSON.stringify(tokens)}'\n`));
    assert.match(agentEnv, /^DOCUMENT_API_URL='http:\/\/host\.docker\.internal:3000\/api\/v1\/'$/m);
    const docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.ok(docEnv.includes(`API_TOKENS='${JSON.stringify(tokens)}'`));
    assert.ok(docEnv.includes(`OPENROUTER_API_KEY='${KEY}'`), 'model key forwarded to the document platform');
    assert.ok(!docEnv.includes('OPENROUTER_MODEL'), 'the document platform .env value wins');
    assert.ok(!docEnv.includes('OPENAI_API_KEY'), 'empty values are not forwarded');
    assert.ok(!docEnv.includes('AI_PROVIDER'), 'openrouter is not mapped when the document platform lacks support');
    for (const file of ['agent.env', 'document-platform.env']) assert.equal(await mode(join(s.root, '.stack', file)), 0o600);

    const c = commands(s);
    const log = (await readFile(s.log, 'utf8')).trim().split('\n');
    assert.deepEqual(log, ['docker compose version --short', 'docker info',
      `${c.legacyDoc} ps -a -q`, `${c.legacyAgent} ps -a -q`, `${c.doc} up -d --build`, `${c.agent} up -d --build`]);
    assert.ok(!log.some(line => line.startsWith('LEAKED')), 'no shell export reaches Compose');

    // Re-running keeps both tokens and does not rewrite .env or make another backup.
    const before = await stat(join(s.root, '.env'));
    const second = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(second.code, 0, second.stderr);
    assert.equal(await tokenOf(s), token); assert.equal(await tokenOf(s, 'smoke-token'), smokeToken);
    assert.equal(await readFile(join(s.root, '.env'), 'utf8'), env);
    assert.equal((await stat(join(s.root, '.env'))).mtimeMs, before.mtimeMs);
    assert.equal((await backups(s)).length, 1);
    assert.doesNotMatch(second.stdout, /Updated API_TOKENS|Created a new access token|Created the smoke/);

    // token, down, status, logs: all with the same project names.
    await writeFile(s.log, '');
    const printed = await run(s.script, ['token'], baseEnv(s, url));
    assert.equal(printed.stdout, token + '\n');
    assert.equal((await run(s.script, ['down'], baseEnv(s, url))).code, 0);
    assert.equal((await run(s.script, ['down', '--volumes'], baseEnv(s, url))).code, 0);
    const status = await run(s.script, ['status'], baseEnv(s, url));
    assert.equal(status.code, 0); assert.match(status.stdout, /ok {4}agent API/); assert.match(status.stdout, /project medical-docs\)/);
    for (const target of [[], ['api'], ['doc:api'], ['worker'], ['agent', '-f'], ['agent:frontend']]) assert.equal((await run(s.script, ['logs', ...target], baseEnv(s, url))).code, 0);
    const calls = (await readFile(s.log, 'utf8')).trim().split('\n').filter(line => line.startsWith('docker compose -'));
    assert.deepEqual(calls, [
      `${c.agent} down`, `${c.legacyAgent} ps -a -q`, `${c.doc} down`, `${c.legacyDoc} ps -a -q`,
      `${c.agent} down --volumes`, `${c.legacyAgent} ps -a -q`, `${c.doc} down --volumes`, `${c.legacyDoc} ps -a -q`,
      `${c.doc} ps`, `${c.agent} ps`, `${c.legacyDoc} ps -a -q`, `${c.legacyAgent} ps -a -q`,
      `${c.doc} logs --tail 100`, `${c.agent} logs --tail 100`,
      `${c.agent} logs --tail 200 api`,
      `${c.doc} logs --tail 200 api`,
      `${c.doc} logs --tail 200 worker`,
      `${c.agent} logs --tail 200 -f`,
      `${c.agent} logs --tail 200 frontend`,
    ]);
    assert.ok(!(await readFile(s.log, 'utf8')).includes('LEAKED'));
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
    const token = await tokenOf(s);
    assert.equal(await readFile(join(s.root, '.env'), 'utf8'),
      `OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free\nLLM_PROVIDER=openrouter\nAPI_TOKENS='{"${token}":"local-user"}'\n`);
    const docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.match(docEnv, /^AI_PROVIDER='openrouter'$/m);
    assert.match(docEnv, /^OPENROUTER_MODEL='nvidia\/nemotron-3\.5-lightning:free'$/m);
    assert.ok((await readFile(s.log, 'utf8')).includes(`${commands(s).docNoEnv} up -d --build`), 'no document .env flag when it has none');
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh up: API_TOKENS in every Compose quoting form is kept; unreadable values stop the run with .env untouched', async () => {
  const s = await setup();
  const { server, url } = await healthServer();
  const A = 'a'.repeat(40), B = 'b'.repeat(40);
  const up = async (content: string) => {
    await rm(join(s.root, '.stack'), { recursive: true, force: true });
    await writeFile(join(s.root, '.env'), content); await chmod(join(s.root, '.env'), 0o640);
    const result = await run(s.script, ['up'], baseEnv(s, url));
    return { result, env: await readFile(join(s.root, '.env'), 'utf8'), token: await tokenOf(s).catch(() => ''), smoke: await tokenOf(s, 'smoke-token').catch(() => '') };
  };
  const agentTokens = async () => JSON.parse(/^API_TOKENS='(.*)'$/m.exec(await readFile(join(s.root, '.stack/agent.env'), 'utf8'))![1]);
  try {
    // Double quotes with \" escapes (reviewer case: alice's token was dropped).
    let r = await up(`OPENROUTER_API_KEY=${KEY}\nAPI_TOKENS="{\\"${A}\\":\\"alice\\"}"\n`);
    assert.equal(r.result.code, 0, r.result.stdout + r.result.stderr);
    assert.equal(r.env, `OPENROUTER_API_KEY=${KEY}\nAPI_TOKENS='{"${A}":"alice","${r.token}":"local-user"}'\n`);
    assert.equal(await mode(join(s.root, '.env')), 0o640, 'the file mode is kept');

    // Single quotes with `export`, and a value with " #" inside the quotes (not a comment there).
    r = await up(`export API_TOKENS='{"${A}": "alice #1"}'  # mine\nOPENROUTER_API_KEY=${KEY}\n`);
    assert.equal(r.result.code, 0, r.result.stdout + r.result.stderr);
    assert.equal(r.env, `API_TOKENS='{"${A}":"alice #1","${r.token}":"local-user"}'\nOPENROUTER_API_KEY=${KEY}\n`);

    // Several assignments with CRLF line endings: only the effective (last) one changes; the others stay byte for byte.
    const crlf = `A=x=y=z\r\nAPI_TOKENS={"${A}":"alice"}\r\nOPENROUTER_API_KEY=${KEY}\r\nAPI_TOKENS={"${B}":"bob"}\r\nLAST=no-newline`;
    r = await up(crlf);
    assert.equal(r.result.code, 0, r.result.stdout + r.result.stderr);
    assert.equal(r.env, crlf.replace(`API_TOKENS={"${B}":"bob"}\r`, `API_TOKENS='{"${B}":"bob","${r.token}":"local-user"}'\r`));

    // Multi-line double-quoted value: replaced as a whole.
    r = await up(`API_TOKENS="{\n\\"${A}\\": \\"alice\\"\n}"\nOPENROUTER_API_KEY=${KEY}\n`);
    assert.equal(r.result.code, 0, r.result.stdout + r.result.stderr);
    assert.equal(r.env, `API_TOKENS='{"${A}":"alice","${r.token}":"local-user"}'\nOPENROUTER_API_KEY=${KEY}\n`);

    // A token shorter than 32 characters: kept in .env, left out of the stack (both APIs refuse it), with a warning.
    r = await up(`OPENROUTER_API_KEY=${KEY}\nAPI_TOKENS={"shorttoken":"me","${A}":"alice"}\n`);
    assert.equal(r.result.code, 0, r.result.stdout + r.result.stderr);
    assert.match(r.result.stdout, /WARNING: API_TOKENS in .*\.env has 1 token\(s\) shorter than 32 characters \(owner: me\)/);
    assert.equal(r.env, `OPENROUTER_API_KEY=${KEY}\nAPI_TOKENS='{"shorttoken":"me","${A}":"alice","${r.token}":"local-user"}'\n`);
    assert.deepEqual(await agentTokens(), { [A]: 'alice', [r.token]: 'local-user', [r.smoke]: 'smoke-test' });
    assert.ok(!r.result.stdout.includes('shorttoken'), 'token values are not printed');

    // Values that Compose reads differently, or not at all: stop, explain the fix, change nothing, write nothing.
    const broken: [string, RegExp][] = [
      [`API_TOKENS={"${A}": "alice #1"}`, /not valid JSON as Docker Compose reads it \(in an unquoted value, " #" starts a comment\)/],
      [`API_TOKENS="{\\"${A}\\":\\"alice\\"}`, /has an opening quote without a closing one/],
      [`API_TOKENS={"${A}":"$USER"}`, /contains "\$", which Docker Compose replaces/],
      [`API_TOKENS='["${A}"]'`, /is not a JSON object/],
      [`API_TOKENS='{"${A}":7}'`, /empty or non-text owner/],
      [`API_TOKENS='{"${A}":"alice"}' trailing`, /text after the closing quote/],
    ];
    await writeFile(s.log, '');
    for (const [assignment, message] of broken) {
      const content = `OPENROUTER_API_KEY=${KEY}\n${assignment}\n`;
      r = await up(content);
      assert.equal(r.result.code, 1, assignment + '\n' + r.result.stdout);
      assert.match(r.result.stderr, message);
      assert.match(r.result.stderr, /Nothing was changed\. Make it one line of JSON in single quotes/);
      assert.equal(r.env, content, '.env untouched: ' + assignment);
      assert.ok(!(r.result.stdout + r.result.stderr).includes(A), 'token values are not printed');
      assert.ok(!(await readFile(s.log, 'utf8').catch(() => '')).includes('up -d'), 'nothing started');
      await writeFile(s.log, '');
    }
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh up: a symlinked .env is edited through the link and keeps its mode', async () => {
  const s = await setup();
  const { server, url } = await healthServer();
  try {
    const secrets = join(s.dir, 'secret files'); await mkdir(secrets);
    const target = join(secrets, 'agent.env');
    await writeFile(target, `OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=x/y:free\n`, { mode: 0o600 }); await chmod(target, 0o600);
    await rm(join(s.root, '.env')); await symlink(target, join(s.root, '.env'));
    const result = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.ok((await lstat(join(s.root, '.env'))).isSymbolicLink(), '.env is still a symlink');
    assert.equal(await readFile(target, 'utf8'), `OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=x/y:free\nAPI_TOKENS='{"${await tokenOf(s)}":"local-user"}'\n`);
    assert.equal(await mode(target), 0o600);
    assert.deepEqual((await readdir(secrets)).sort(), ['agent.env'], 'no temporary file left');
    assert.match(result.stdout, /symlink to .*secret files\/agent\.env/);
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh up: the document platform keeps its own API_TOKENS; DOC_AI_PROVIDER wins over its AI_PROVIDER', async () => {
  const D = 'd'.repeat(40);
  const s = await setup({ openRouterDoc: true, docEnv: `API_TOKENS={"${D}":"doc-user"}\nAI_PROVIDER=local\n` });
  const { server, url } = await healthServer();
  try {
    const mapped = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(mapped.code, 0, mapped.stdout + mapped.stderr);
    const token = await tokenOf(s), smoke = await tokenOf(s, 'smoke-token');
    let docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.ok(docEnv.includes(`API_TOKENS='${JSON.stringify({ [D]: 'doc-user', [OTHER_TOKEN]: 'someone', [token]: 'local-user', [smoke]: 'smoke-test' })}'`));
    assert.ok(!docEnv.includes('AI_PROVIDER'), 'its own AI_PROVIDER is respected without DOC_AI_PROVIDER');
    assert.ok(!(await readFile(join(s.root, '.stack/agent.env'), 'utf8')).includes(D), 'document-only tokens stay out of the agent');

    const forced = await run(s.script, ['up'], baseEnv(s, url, { DOC_AI_PROVIDER: 'openrouter', AI_PROVIDER: 'gemini' }));
    assert.equal(forced.code, 0, forced.stdout + forced.stderr);
    docEnv = await readFile(join(s.root, '.stack/document-platform.env'), 'utf8');
    assert.match(docEnv, /^AI_PROVIDER='openrouter'$/m);
    assert.match(forced.stdout, /Note: DOC_AI_PROVIDER=openrouter overrides AI_PROVIDER=local from .*\.env/);

    await writeFile(join(s.doc, '.env'), `API_TOKENS={"${D}": "doc #1"}\n`);
    const broken = await run(s.script, ['up'], baseEnv(s, url));
    assert.equal(broken.code, 1); assert.match(broken.stderr, /API_TOKENS in .*ai-document-intelligence-platform\/\.env is not valid JSON/);
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

test('stack.sh: stacks under the old directory-name projects are stopped (volumes kept) by up and down, and shown by status', async () => {
  const s = await setup();
  const { server, url } = await healthServer();
  const env = baseEnv(s, url, { FAKE_LEGACY_PROJECTS: 'agentic-ai-platform ai-document-intelligence-platform' });
  try {
    const c = commands(s);
    const up = await run(s.script, ['up'], env);
    assert.equal(up.code, 0, up.stdout + up.stderr);
    assert.match(up.stdout, /Stopping containers of Compose project 'ai-document-intelligence-platform'[\s\S]*STACK_DOC_PROJECT=ai-document-intelligence-platform scripts\/stack.sh up/);
    let log = (await readFile(s.log, 'utf8')).trim().split('\n').filter(line => line.startsWith('docker compose -'));
    assert.deepEqual(log, [`${c.legacyDoc} ps -a -q`, `${c.legacyDoc} down`, `${c.legacyAgent} ps -a -q`, `${c.legacyAgent} down`,
      `${c.docNoEnv} up -d --build`, `${c.agent} up -d --build`]);
    await writeFile(s.log, '');
    const status = await run(s.script, ['status'], env);
    assert.match(status.stdout, /NOTE: project 'agentic-ai-platform'/);
    await run(s.script, ['down', '--volumes'], env);
    log = (await readFile(s.log, 'utf8')).trim().split('\n').filter(line => line.includes(' down'));
    assert.deepEqual(log, [`${c.agent} down --volumes`, `${c.legacyAgent} down`, `${c.docNoEnv} down --volumes`, `${c.legacyDoc} down`], 'old volumes are never deleted');

    const same = await run(s.script, ['up'], baseEnv(s, url, { STACK_DOC_PROJECT: 'x', STACK_AGENT_PROJECT: 'x' }));
    assert.equal(same.code, 1); assert.match(same.stderr, /must differ/);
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
    assert.match(await readFile(s.log, 'utf8'), /document-platform\.env -p medical-docs .* logs --tail 60 api/);

    const unknown = await run(s.script, ['bogus'], baseEnv(s, url));
    assert.equal(unknown.code, 2); assert.match(unknown.stderr, /scripts\/stack.sh up/);
  } finally { server.close(); await rm(s.dir, { recursive: true, force: true }); }
});

// A stand-in for the whole running stack (document API, agent API and UI on one port) that records which token each request used.
type ChatMode = 'ok' | 'internal-500' | 'model-503' | 'model-502' | 'model-504' | 'plain-503' | 'proxy-502';
function fakeStack(smokeToken: string) {
  const state = { mode: 'ok' as ChatMode, saved: false, deleted: false, tokens: new Set<string>() };
  const documentId = '11111111-1111-4111-8111-111111111111', recordId = '22222222-2222-4222-8222-222222222222';
  const failures: Record<Exclude<ChatMode, 'ok'>, [number, unknown]> = {
    'internal-500': [500, { error: 'internal error' }],
    'model-503': [503, { error: 'The AI model provider\'s usage limit for this key is used up. Add credits or try again later.' }],
    'model-502': [502, { error: 'The AI model provider rejected the API key or its credit limit. Check the provider key and its limit.' }],
    'model-504': [504, { error: 'The AI model did not respond in time' }],
    'plain-503': [503, { error: 'Service Unavailable' }],
    'proxy-502': [502, '<html><body>502 Bad Gateway</body></html>'],
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, body?: unknown) => {
      res.statusCode = status;
      if (body === undefined) { res.end(); return; }
      if (typeof body === 'string') { res.setHeader('content-type', 'text/html'); res.end(body); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://x'), path = url.pathname;
    if (path === '/health') return send(200, { status: 'ok' });
    if (path === '/') { res.end('<!doctype html><div id="root"></div>'); return; }
    state.tokens.add(req.headers.authorization || '');
    if (req.headers.authorization !== `Bearer ${smokeToken}`) return send(401, { error: 'invalid credentials' });
    const record = { id: recordId, version: 1, document_id: documentId, medicines: [{ name: 'Amlodipine' }] };
    if (path === '/api/v1/prescriptions' && req.method === 'GET') {
      // 100 unrelated records first: the smoke test must find its record on the next page.
      if (url.searchParams.get('offset') === '0' || !url.searchParams.get('offset'))
        return send(200, { records: Array.from({ length: 100 }, (_, i) => ({ id: `other-${i}`, version: 1, document_id: `other-doc-${i}` })), hasMore: true });
      return send(200, { records: state.saved && !state.deleted ? [record] : [], hasMore: false });
    }
    if (path === `/api/v1/prescriptions/${recordId}` && req.method === 'GET') return state.saved && !state.deleted ? send(200, { ...record, version: 2 }) : send(404, { error: 'prescription not found' });
    if (path === `/api/v1/prescriptions/${recordId}` && req.method === 'DELETE') {
      const parsed = JSON.parse(body);
      if (parsed.version !== 2 || parsed.confirm !== true) return send(409, { error: 'prescription has changed; reload and retry' });
      state.deleted = true; return send(204);
    }
    if (path === '/chat/conversations') return req.method === 'GET' ? send(200, []) : send(201, { id: 'conversation-1' });
    if (path === '/chat/documents') return send(202, { id: documentId, status: 'queued' });
    if (path === `/chat/documents/${documentId}`) return send(200, { status: 'completed', result: { documentType: 'prescription' } });
    if (path === '/chat/messages' || path.startsWith('/chat/approvals/')) {
      if (state.mode !== 'ok') { const [status, error] = failures[state.mode]; return send(status, error); }
      if (path.startsWith('/chat/approvals/')) { state.saved = true; return send(200, { status: 'completed', messages: [{ role: 'assistant', content: 'Saved.' }], pending: [] }); }
      if (JSON.parse(body).text.startsWith('Save the prescription')) return send(200, { status: 'awaiting_approval', messages: [],
        pending: [{ tool: 'create_prescription', callId: 'call-1', interruptId: 'interrupt-1', args: { documentId, medicines: [{ name: 'Amlodipine' }] } }] });
      return send(200, { status: 'completed', messages: [{ role: 'assistant', content: 'Your saved prescriptions list: Amlodipine' }], pending: [] });
    }
    send(404, { error: 'not found' });
  });
  return { server, state };
}

test('stack.sh smoke: runs from any directory as the smoke-test owner, cleans up, and only "AI model" 502/503/504 are model warnings', async () => {
  const s = await setup({ smoke: true });
  const elsewhere = join(s.dir, 'some other dir'); await mkdir(elsewhere);
  try {
    await mkdir(join(s.root, '.stack'), { mode: 0o700 });
    const userToken = 'U'.repeat(48), smokeToken = 'S'.repeat(48);
    await writeFile(join(s.root, '.stack/token'), userToken + '\n', { mode: 0o600 });
    const noSmokeToken = await run(s.script, ['smoke'], { PATH: process.env.PATH || '' }, elsewhere);
    assert.equal(noSmokeToken.code, 1); assert.match(noSmokeToken.stderr, /no smoke test token yet .*Run: scripts\/stack.sh up/);
    await writeFile(join(s.root, '.stack/smoke-token'), smokeToken + '\n', { mode: 0o600 });

    const { server, state } = fakeStack(smokeToken);
    const url = await listen(server);
    const smoke = (extra: Record<string, string> = {}) => run(s.script, ['smoke'],
      { PATH: process.env.PATH || '', STACK_DOC_URL: url, STACK_AGENT_URL: url, STACK_UI_URL: url, SMOKE_POLL_INTERVAL_MS: '10', ...extra }, elsewhere);
    const row = (output: string, check: string) => output.split('\n').find(line => line.includes(check))?.trim().split(/\s+/)[0];
    try {
      const ok = await smoke();
      assert.equal(ok.code, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /RESULT: PASS \(all checks passed\)/);
      assert.equal(row(ok.stdout, 'Approve and save'), 'PASS', 'the record is found past the first 100 rows');
      assert.equal(row(ok.stdout, 'Delete smoke record'), 'PASS');
      assert.ok(state.saved && state.deleted, 'the saved record is deleted afterwards');
      assert.deepEqual([...state.tokens], [`Bearer ${smokeToken}`], 'only the smoke token is used; yours never is');
      assert.match(ok.stdout, /runs as the owner of the smoke token \(smoke-test/);
      assert.ok(!(ok.stdout + ok.stderr).includes(smokeToken) && !(ok.stdout + ok.stderr).includes(userToken));

      // A 500 is a bug, not a model problem (reviewer case: it used to pass with a warning).
      const expectations: [ChatMode, number, RegExp][] = [
        ['internal-500', 1, /RESULT: FAIL/],
        ['plain-503', 1, /RESULT: FAIL/],
        ['proxy-502', 1, /RESULT: FAIL/],
        ['model-503', 0, /RESULT: PASS WITH WARNINGS: infrastructure OK, model quota exhausted or rate limited/],
        ['model-502', 0, /RESULT: PASS WITH WARNINGS: infrastructure OK, model provider unavailable/],
        ['model-504', 0, /RESULT: PASS WITH WARNINGS: infrastructure OK, model provider unavailable/],
      ];
      for (const [mode, code, result] of expectations) {
        state.mode = mode;
        const r = await smoke();
        assert.equal(r.code, code, mode + '\n' + r.stdout + r.stderr);
        assert.match(r.stdout, result, mode);
        assert.equal(row(r.stdout, 'Agent proposes save'), code ? 'FAIL' : 'WARN', mode);
        if (mode === 'internal-500') assert.match(r.stdout, /HTTP 500: internal error\. This is not a model provider failure/);
      }
      state.mode = 'model-503';
      assert.equal((await smoke({ SMOKE_STRICT_MODEL: '1' })).code, 1, 'strict mode fails on model problems');
    } finally { server.close(); }
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('smoke.ts started through a symlinked path still runs and always ends with a RESULT line', async () => {
  const s = await setup({ smoke: true });
  try {
    const link = join(s.dir, 'linked scripts'); await symlink(join(s.root, 'scripts'), link);
    const result = await new Promise<Run>(resolve => execFile(process.execPath, ['--import', 'tsx', join(link, 'smoke.ts')],
      { cwd: s.root, env: { PATH: process.env.PATH || '' }, timeout: 60000 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })));
    // No token (no .stack/smoke-token next to this copy): it did not run, so it must say so and exit non-zero.
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /RESULT: FAIL \(the smoke test did not run: No smoke test token/);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});
