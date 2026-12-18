// Prepares configuration for scripts/stack.sh. Plain Node (no dependencies) so it runs before `npm install`.
//
// - Creates the shared access token once (STACK_DIR/token, mode 600).
// - Sets API_TOKENS in the agent .env to a map that contains the token. Every other byte of .env is preserved;
//   other tokens already in API_TOKENS are kept.
// - Writes STACK_DIR/agent.env and STACK_DIR/document-platform.env, the Compose --env-file overrides for each stack.
//
// Secret values are never printed: messages name variables only.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OWNER = process.env.STACK_OWNER || 'local-user';
const MIN_TOKEN = 32;

// Minimal dotenv reader matching what Compose and `node --env-file` accept for simple files: KEY=value, optional
// `export `, single/double quotes, and ` #` comments after unquoted values. Later assignments win.
export function parseEnv(text) {
  const values = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) value = value.slice(1, value.indexOf(quote, 1));
    else value = value.replace(/\s+#.*$/, '').trim();
    values[match[1]] = value;
  }
  return values;
}

// Compose env-file line. Single quotes are literal in Compose, so no interpolation happens inside the value.
function line(key, value) {
  if (/[\r\n]/.test(value)) throw new Error(`${key} contains a line break; fix it in .env`);
  if (!value.includes("'")) return `${key}='${value}'`;
  if (!/["\\$]/.test(value)) return `${key}="${value}"`;
  throw new Error(`${key} contains both quote kinds or a $; simplify it in .env`);
}

function writePrivate(path, content) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

function readToken(stackDir) {
  const path = join(stackDir, 'token');
  if (existsSync(path)) {
    const token = readFileSync(path, 'utf8').trim();
    if (token.length < MIN_TOKEN || /[^A-Za-z0-9_-]/.test(token)) throw new Error(`${path} is not a valid token; delete it to generate a new one`);
    chmodSync(path, 0o600);
    return { token, created: false };
  }
  const token = randomBytes(36).toString('base64url'); // 48 characters
  writePrivate(path, token + '\n');
  return { token, created: true };
}

// Replaces every API_TOKENS assignment in .env (or appends one). Returns the merged token map.
function updateAgentEnv(envPath, token) {
  const original = readFileSync(envPath, 'utf8');
  const current = parseEnv(original).API_TOKENS;
  let tokens = {};
  if (current && current.trim()) {
    try {
      const parsed = JSON.parse(current);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      tokens = parsed;
    } catch {
      console.log('warning: API_TOKENS in .env was not a JSON object; replacing it with the stack token only');
    }
  }
  // Keep the user's other valid tokens; the stack token always maps to the stack owner.
  const merged = {};
  for (const [key, owner] of Object.entries(tokens)) if (key.length >= MIN_TOKEN && typeof owner === 'string' && owner.trim()) merged[key] = owner;
  merged[token] = OWNER;
  const value = JSON.stringify(merged);
  const assignment = line('API_TOKENS', value);
  const lines = original.split('\n');
  let found = false;
  const updated = lines.map(raw => {
    if (!/^\s*(?:export\s+)?API_TOKENS\s*=/.test(raw)) return raw;
    found = true;
    return assignment + (raw.endsWith('\r') ? '\r' : '');
  });
  let next = updated.join('\n');
  if (!found) next = original + (original === '' || original.endsWith('\n') ? '' : '\n') + assignment + '\n';
  if (next !== original) {
    const mode = statSync(envPath).mode & 0o777;
    const temp = `${envPath}.${process.pid}.tmp`;
    writeFileSync(temp, next, { mode });
    chmodSync(temp, mode);
    renameSync(temp, envPath);
    console.log(`Updated API_TOKENS in ${envPath} (other settings unchanged)`);
  }
  return merged;
}

// The same provider choice as backend/src/platform/model.ts, from names and presence only.
function agentProvider(env) {
  const explicit = (env.LLM_PROVIDER || '').trim().toLowerCase();
  if (explicit) return explicit;
  if ((env.LLM_GATEWAY_API_KEY || '').trim()) return 'gateway';
  if ((env.OPENROUTER_API_KEY || '').trim()) return 'openrouter';
  if ((env.OPENAI_API_KEY || '').trim()) return 'openai';
  if ((env.GEMINI_API_KEY || '').trim()) return 'gemini';
  return '';
}

const PROVIDER_KEYS = { gateway: 'LLM_GATEWAY_API_KEY', openrouter: 'OPENROUTER_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY' };
// Model settings shared with the document platform. Only non-empty values are forwarded.
const FORWARD = ['OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'OPENROUTER_BASE_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_BASE_URL', 'EMBEDDING_MODEL',
  'GEMINI_API_KEY', 'GEMINI_MODEL', 'OPENAI_API_KEY', 'OPENAI_MODEL'];

function documentSupportsOpenRouter(docRoot) {
  const dir = join(docRoot, 'apps/llm-service/app');
  try {
    return readdirSync(dir).filter(name => name.endsWith('.py')).some(name => /openrouter/i.test(readFileSync(join(dir, name), 'utf8')));
  } catch { return false; }
}

function isLocalUrl(value) {
  try { return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(new URL(value).hostname); } catch { return false; }
}

export function prepare({ root, stackDir, docRoot, env = process.env }) {
  const envPath = join(root, '.env');
  if (!existsSync(envPath)) throw new Error(`${envPath} not found. Create it with: cp .env.example .env, then set a model key (see docs/SETUP.md)`);
  mkdirSync(stackDir, { recursive: true, mode: 0o700 });
  chmodSync(stackDir, 0o700);
  const fileEnv = parseEnv(readFileSync(envPath, 'utf8'));
  // Compose gives variables exported in the shell precedence over env files, so check what it will actually use.
  const effective = { ...fileEnv };
  for (const key of [...FORWARD, 'LLM_PROVIDER', 'LLM_GATEWAY_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) if (env[key] !== undefined) effective[key] = env[key];

  const provider = agentProvider(effective);
  if (!provider) throw new Error('No model key in .env. Set OPENROUTER_API_KEY (or LLM_GATEWAY_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY); see docs/SETUP.md');
  if (!PROVIDER_KEYS[provider]) throw new Error(`LLM_PROVIDER must be gateway, openrouter, openai or gemini (got "${provider}")`);
  if (!(effective[PROVIDER_KEYS[provider]] || '').trim()) throw new Error(`LLM_PROVIDER=${provider} needs ${PROVIDER_KEYS[provider]} in .env`);
  const warnings = [];
  if (provider === 'openrouter') {
    const model = (effective.OPENROUTER_MODEL || '').trim() || 'openai/gpt-4o-mini';
    if (!model.endsWith(':free')) warnings.push(
      `OPENROUTER_MODEL is "${model}", a paid model. A key with a $0 credit limit gets "403 Key limit exceeded" for it.\n` +
      '         Either raise the key\'s limit at https://openrouter.ai/settings/keys, or set a free tool-calling model in .env, e.g.\n' +
      '         OPENROUTER_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free  then run scripts/stack.sh up again.');
  }

  const { token, created } = readToken(stackDir);
  if (created) console.log(`Created a new access token in ${join(stackDir, 'token')}`);
  const tokens = updateAgentEnv(envPath, token);
  const apiTokens = JSON.stringify(tokens);

  // Inside the agent container, localhost is the container itself; reach the document API through the host.
  const configuredDocumentUrl = env.STACK_DOCUMENT_API_URL || fileEnv.DOCUMENT_API_URL || '';
  const documentApiUrl = env.STACK_DOCUMENT_API_URL || (!configuredDocumentUrl || isLocalUrl(configuredDocumentUrl)
    ? 'http://host.docker.internal:3000/api/v1/' : configuredDocumentUrl);
  writePrivate(join(stackDir, 'agent.env'), ['# Generated by scripts/stack.sh. Overrides .env for the agent stack. Do not commit.',
    line('API_TOKENS', apiTokens), line('DOCUMENT_API_URL', documentApiUrl), ''].join('\n'));
  if (fileEnv.EXPENSEPILOT_API_URL && isLocalUrl(fileEnv.EXPENSEPILOT_API_URL))
    warnings.push('EXPENSEPILOT_API_URL points at localhost, which inside the agent container is the container itself; use host.docker.internal instead.');

  // Document platform: its own .env (if any) is loaded first by stack.sh, so never override what it sets; API_TOKENS always comes from here.
  const docEnvPath = join(docRoot, '.env');
  const docOwn = existsSync(docEnvPath) ? parseEnv(readFileSync(docEnvPath, 'utf8')) : {};
  const docLines = ['# Generated by scripts/stack.sh. Overrides for the document platform stack. Do not commit.', line('API_TOKENS', apiTokens)];
  const forwarded = [];
  for (const key of FORWARD) {
    const value = (effective[key] || '').trim();
    if (value && !(docOwn[key] || '').trim()) { docLines.push(line(key, value)); forwarded.push(key); }
  }
  const openRouter = documentSupportsOpenRouter(docRoot);
  const mapped = env.DOC_AI_PROVIDER || ({ openai: 'openai', gemini: 'gemini', openrouter: openRouter ? 'openrouter' : '' }[provider] || '');
  if (mapped && !(docOwn.AI_PROVIDER || '').trim()) { docLines.push(line('AI_PROVIDER', mapped)); forwarded.push('AI_PROVIDER=' + mapped); }
  writePrivate(join(stackDir, 'document-platform.env'), docLines.join('\n') + '\n');
  console.log(`Document platform settings: API_TOKENS${forwarded.length ? ', ' + forwarded.join(', ') : ''}`);
  if (provider === 'openrouter' && !openRouter && !mapped)
    console.log('Note: this document platform checkout has no OpenRouter support yet; its llm-service uses AI_PROVIDER=auto (local extraction unless it has its own Gemini/OpenAI key).');
  for (const warning of warnings) console.log('WARNING: ' + warning);
  return { token, tokens, documentApiUrl, forwarded, warnings };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('stack-env.mjs')) {
  try {
    const root = process.env.STACK_ROOT, stackDir = process.env.STACK_DIR, docRoot = process.env.STACK_DOC_ROOT;
    if (!root || !stackDir || !docRoot) throw new Error('STACK_ROOT, STACK_DIR and STACK_DOC_ROOT are required (run scripts/stack.sh instead)');
    prepare({ root, stackDir, docRoot });
  } catch (error) {
    console.error('error: ' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
