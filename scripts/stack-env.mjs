// Prepares configuration for scripts/stack.sh. Plain Node (no dependencies) so it runs before `npm install`.
//
// - Creates two access tokens once (mode 600): STACK_DIR/token for you (owner local-user) and STACK_DIR/smoke-token for
//   scripts/smoke.ts (owner smoke-test), so smoke runs never write into your records.
// - Merges your token into API_TOKENS in the agent .env. Every other byte of .env is preserved, other tokens are kept, a
//   symlinked .env is edited through the link, and a timestamped backup is written to STACK_DIR first. A value that cannot be
//   read the way Docker Compose reads it is never rewritten: the run stops and says how to fix it.
// - Writes STACK_DIR/agent.env and STACK_DIR/document-platform.env, the Compose --env-file overrides for each stack.
//
// Secret values are never printed: messages name variables (and owner IDs) only.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const OWNER = process.env.STACK_OWNER || 'local-user';
export const SMOKE_OWNER = 'smoke-test';
const MIN_TOKEN = 32;

// Reads an env file the way Docker Compose does: `KEY=value` with optional `export `; single quotes are literal; double quotes
// take backslash escapes (\" \\ \n \r) and may span lines; unquoted values end at ` #` (a comment) and are trimmed.
// Returns every assignment in order with the lines it spans. `dollar` marks values Compose would interpolate.
export function parseEnvEntries(text) {
  const lines = text.split('\n');
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    const line = lines[i].replace(/\r$/, '');
    if (/^\s*(#|$)/.test(line)) continue;
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    const entry = { key, value: '', quote: '', error: '', dollar: false, start, end: start };
    const quote = rest[0];
    if (quote === "'" || quote === '"') {
      entry.quote = quote;
      let body = rest.slice(1), raw = '', close = -1;
      for (;;) {
        close = closingQuote(body, quote);
        if (close >= 0) { raw += body.slice(0, close); break; }
        if (i + 1 >= lines.length) break;
        raw += body + '\n'; i++; body = lines[i].replace(/\r$/, '');
      }
      entry.end = i;
      if (close < 0) entry.error = 'has an opening quote without a closing one';
      else if (body.slice(close + 1).trim() && !/^\s*#/.test(body.slice(close + 1))) entry.error = 'has text after the closing quote';
      if (quote === '"') {
        entry.dollar = /(^|[^\\])\$/.test(raw);
        entry.value = raw.replace(/\\([\s\S])/g, (_, c) => c === 'n' ? '\n' : c === 'r' ? '\r' : c === '$' ? '\\$' : c);
      } else entry.value = raw;
    } else {
      entry.value = rest.replace(/(^|\s)#.*$/, '').trim();
      entry.dollar = entry.value.includes('$');
    }
    entries.push(entry);
  }
  return entries;
}

function closingQuote(body, quote) {
  if (quote === "'") return body.indexOf("'");
  for (let j = 0; j < body.length; j++) {
    if (body[j] === '\\') j++;
    else if (body[j] === '"') return j;
  }
  return -1;
}

// Last assignment wins, as in Compose. Values that could not be read are left out.
export function parseEnv(text) {
  const values = {};
  for (const entry of parseEnvEntries(text)) if (!entry.error) values[entry.key] = entry.value;
  return values;
}

const FIX = 'Nothing was changed. Make it one line of JSON in single quotes, for example API_TOKENS=\'{"<token of 32+ characters>":"<owner>"}\', then run scripts/stack.sh up again.';

// The token map of an API_TOKENS assignment, read strictly. Throws (without printing the value) when it is not a JSON object of owners.
export function readTokens(entry, file) {
  if (!entry) return {};
  const where = `API_TOKENS in ${file}`;
  if (entry.error) throw new Error(`${where} ${entry.error}. ${FIX}`);
  if (entry.dollar) throw new Error(`${where} contains "$", which Docker Compose replaces with a variable. ${FIX}`);
  const text = entry.value.trim();
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw new Error(`${where} is not valid JSON as Docker Compose reads it${entry.quote ? '' : ' (in an unquoted value, " #" starts a comment)'}. ${FIX}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${where} is not a JSON object. ${FIX}`);
  for (const owner of Object.values(parsed)) if (typeof owner !== 'string' || !owner.trim()) throw new Error(`${where} maps a token to an empty or non-text owner. ${FIX}`);
  return parsed;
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

function readToken(stackDir, name) {
  const path = join(stackDir, name);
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

// Both APIs refuse to start when any token is shorter than 32 characters, so those are left out of the stack, with a warning.
function usable(tokens, file, warnings) {
  const kept = {}, short = [];
  for (const [token, owner] of Object.entries(tokens)) if (token.length >= MIN_TOKEN) kept[token] = owner; else short.push(owner);
  if (short.length) warnings.push(`API_TOKENS in ${file} has ${short.length} token(s) shorter than ${MIN_TOKEN} characters (owner: ${short.join(', ')}). `
    + 'Both APIs refuse such tokens, so the stack leaves them out. Replace them with longer tokens.');
  return kept;
}

const timestamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// Merges the stack token into the effective (last) API_TOKENS assignment of .env, or appends one. Returns the map from .env.
function updateAgentEnv(envPath, stackDir, token) {
  const target = realpathSync(envPath); // a symlinked .env is edited where it points
  const original = readFileSync(target, 'utf8');
  const last = parseEnvEntries(original).filter(entry => entry.key === 'API_TOKENS').at(-1);
  const existing = readTokens(last, envPath);
  const merged = { ...existing, [token]: OWNER };
  if (last && JSON.stringify(merged) === JSON.stringify(existing)) return merged;
  const assignment = line('API_TOKENS', JSON.stringify(merged));
  let next;
  if (last) {
    const lines = original.split('\n');
    lines.splice(last.start, last.end - last.start + 1, assignment + (lines[last.end].endsWith('\r') ? '\r' : ''));
    next = lines.join('\n');
  } else next = original + (original === '' || original.endsWith('\n') ? '' : '\n') + assignment + '\n';
  const backup = join(stackDir, `env-backup-${timestamp()}`);
  writePrivate(backup, original);
  const mode = statSync(target).mode & 0o777;
  const temp = join(dirname(target), `.env.${process.pid}.tmp`);
  writeFileSync(temp, next, { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
  console.log(`Updated API_TOKENS in ${envPath}${target !== envPath ? ` (symlink to ${target})` : ''}; other settings unchanged. Backup: ${backup}`);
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
  const envText = readFileSync(envPath, 'utf8');
  const fileEnv = parseEnv(envText);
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

  // Read every token map strictly before anything is written, so a bad value stops the run with .env untouched.
  readTokens(parseEnvEntries(envText).filter(entry => entry.key === 'API_TOKENS').at(-1), envPath);
  const docEnvPath = join(docRoot, '.env');
  const docText = existsSync(docEnvPath) ? readFileSync(docEnvPath, 'utf8') : '';
  const docOwn = parseEnv(docText);
  const docTokens = readTokens(parseEnvEntries(docText).filter(entry => entry.key === 'API_TOKENS').at(-1), docEnvPath);

  const { token, created } = readToken(stackDir, 'token');
  if (created) console.log(`Created a new access token in ${join(stackDir, 'token')}`);
  const smoke = readToken(stackDir, 'smoke-token');
  if (smoke.created) console.log(`Created the smoke test token (owner ${SMOKE_OWNER}) in ${join(stackDir, 'smoke-token')}`);
  const fromEnv = updateAgentEnv(envPath, stackDir, token);
  const tokens = { ...usable(fromEnv, envPath, warnings), [token]: OWNER, [smoke.token]: SMOKE_OWNER };
  const apiTokens = JSON.stringify(tokens);

  // Inside the agent container, localhost is the container itself; reach the document API through the host.
  const configuredDocumentUrl = env.STACK_DOCUMENT_API_URL || fileEnv.DOCUMENT_API_URL || '';
  const documentApiUrl = env.STACK_DOCUMENT_API_URL || (!configuredDocumentUrl || isLocalUrl(configuredDocumentUrl)
    ? 'http://host.docker.internal:3000/api/v1/' : configuredDocumentUrl);
  writePrivate(join(stackDir, 'agent.env'), ['# Generated by scripts/stack.sh. Overrides .env for the agent stack. Do not commit.',
    line('API_TOKENS', apiTokens), line('DOCUMENT_API_URL', documentApiUrl), ''].join('\n'));
  if (fileEnv.EXPENSEPILOT_API_URL && isLocalUrl(fileEnv.EXPENSEPILOT_API_URL))
    warnings.push('EXPENSEPILOT_API_URL points at localhost, which inside the agent container is the container itself; use host.docker.internal instead.');

  // Document platform: its own .env (if any) is loaded first by stack.sh, so never override what it sets, except API_TOKENS
  // (its own tokens are kept and the stack tokens added) and AI_PROVIDER when DOC_AI_PROVIDER asks for it.
  const docApiTokens = JSON.stringify({ ...usable(docTokens, docEnvPath, warnings), ...tokens });
  const docLines = ['# Generated by scripts/stack.sh. Overrides for the document platform stack. Do not commit.', line('API_TOKENS', docApiTokens)];
  const forwarded = [];
  if (Object.keys(docTokens).length) forwarded.push(`API_TOKENS (with the ${Object.keys(docTokens).length} token(s) from its own .env)`);
  else forwarded.push('API_TOKENS');
  for (const key of FORWARD) {
    const value = (effective[key] || '').trim();
    if (value && !(docOwn[key] || '').trim()) { docLines.push(line(key, value)); forwarded.push(key); }
  }
  const openRouter = documentSupportsOpenRouter(docRoot);
  const forced = (env.DOC_AI_PROVIDER || '').trim();
  const mapped = forced || ({ openai: 'openai', gemini: 'gemini', openrouter: openRouter ? 'openrouter' : '' }[provider] || '');
  if (forced || (mapped && !(docOwn.AI_PROVIDER || '').trim())) { docLines.push(line('AI_PROVIDER', mapped)); forwarded.push('AI_PROVIDER=' + mapped); }
  writePrivate(join(stackDir, 'document-platform.env'), docLines.join('\n') + '\n');
  console.log(`Document platform settings: ${forwarded.join(', ')}`);
  if (forced && (docOwn.AI_PROVIDER || '').trim() && docOwn.AI_PROVIDER.trim() !== forced)
    console.log(`Note: DOC_AI_PROVIDER=${forced} overrides AI_PROVIDER=${docOwn.AI_PROVIDER.trim()} from ${docEnvPath}.`);
  if (provider === 'openrouter' && !openRouter && !mapped)
    console.log('Note: this document platform checkout has no OpenRouter support yet; its llm-service uses AI_PROVIDER=auto (local extraction unless it has its own Gemini/OpenAI key).');
  for (const warning of warnings) console.log('WARNING: ' + warning);
  return { token, smokeToken: smoke.token, tokens, documentApiUrl, forwarded, warnings };
}

function isMain() {
  try { return !!process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(new URL(import.meta.url))).href; }
  catch { return false; }
}

if (isMain()) {
  try {
    const root = process.env.STACK_ROOT, stackDir = process.env.STACK_DIR, docRoot = process.env.STACK_DOC_ROOT;
    if (!root || !stackDir || !docRoot) throw new Error('STACK_ROOT, STACK_DIR and STACK_DOC_ROOT are required (run scripts/stack.sh instead)');
    prepare({ root, stackDir, docRoot });
  } catch (error) {
    console.error('error: ' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
