# Setup

The agent platform runs a LangGraph agent API backed by PostgreSQL. Two domains are served:

- **Medical** (`/chat/...`): prescription records, document upload proxy and the medical chat UI.
- **ExpensePilot finance** (`/expensepilot/chat/...`): transactions, categories and spending summaries. Mounted only when `AGENT_SHARED_SECRET` is set. The ExpensePilot Worker proxies `/agent/platform` to it.

Every write (create, update, delete) pauses for human approval. Model calls go through **LLM Gateway** (default), **OpenRouter**, direct OpenAI or **Google Gemini**.

## Run the full stack with Docker

One command starts the document platform and this agent platform together, so you can upload a prescription, chat with the medical agent and approve saves in the browser.

1. Install Docker Desktop for Mac (https://www.docker.com/products/docker-desktop/ or `brew install --cask docker`), open it once and wait until it reports that the engine is running.
2. Clone the document platform next to this repository (`../ai-document-intelligence-platform`), or set `DOCUMENT_PLATFORM_PATH=/path/to/it`.
3. Make sure `.env` has a model key (see [Configure the model](#1-configure-the-model)). For OpenRouter with a $0 credit limit, use a `:free` model (see Troubleshooting).
4. Start everything:

   ```bash
   scripts/stack.sh up
   ```

   The first run builds all images and takes several minutes. The script creates a random access token once (`.stack/token`, gitignored, mode 600), sets `API_TOKENS` in `.env` to include it (every other line of `.env` stays as it was), and writes the Compose overrides `.stack/agent.env` and `.stack/document-platform.env`. Both stacks get the same token mapped to the owner `local-user`, because the agent forwards your token to the document API. Your model settings (`OPENROUTER_*`, plus `OPENAI_*`, `GEMINI_*`, `EMBEDDING_*` when set) are passed to the document platform unless its own `.env` sets them. Key values are never printed. It is safe to run again; the token stays the same.
5. Open the medical agent UI at http://127.0.0.1:8081 and paste the access token it printed (`scripts/stack.sh token` shows it again). The document platform UI is at http://127.0.0.1:8080.
6. Check the whole path end to end:

   ```bash
   scripts/stack.sh smoke     # or: npm run smoke
   ```

   It checks both APIs and the UI, uploads a synthetic prescription image (`scripts/fixtures/synthetic-prescription.png`, no real patient data) through the agent, waits for processing, asks the agent to save it, approves the proposal, verifies the stored record and asks a search question. It prints a PASS/WARN/FAIL table. It exits 1 when the infrastructure is broken. When only the model provider fails (quota used up, rate limit, rejected key), it exits 0 and reports `infrastructure OK, model quota exhausted` (or `model provider unavailable`); set `SMOKE_STRICT_MODEL=1` to make that a failure.

Other commands: `scripts/stack.sh status`, `scripts/stack.sh logs [api|worker|ocr-service|llm-service|doc:api|agent:frontend|...] [-f]`, `scripts/stack.sh down` (add `--volumes` to also delete both databases and uploaded files).

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| `docker was not found` or `the Docker engine is not running` | Install or start Docker Desktop, then rerun `scripts/stack.sh up`. |
| `port 3001 is in use by node` (or 3000, 8080, 8081, 5433) | Stop the local process (for example `npm run dev`) and rerun. |
| Smoke: `Token accepted` FAIL with HTTP 401 | The stacks have different `API_TOKENS`. Rerun `scripts/stack.sh up`; it resyncs both. |
| Smoke: `Upload via agent proxy` FAIL with HTTP 502 | The agent container cannot reach the document API. `scripts/stack.sh status`, then `scripts/stack.sh logs doc:api`. |
| Smoke: `Document processing` failed or timed out | `scripts/stack.sh logs worker` and `scripts/stack.sh logs ocr-service`. |
| `up` warns that `OPENROUTER_MODEL` is a paid model, or chat fails with `rejected the API key or its credit limit` | The key has a $0 credit limit, so only `:free` models work. Raise the limit at https://openrouter.ai/settings/keys, or set a free tool-calling model in `.env`, for example `OPENROUTER_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free` (also `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3.5-lightning:free`), then rerun `scripts/stack.sh up`. |
| Chat fails with `usage limit for this key is used up` (HTTP 503), or smoke says `model quota exhausted` | OpenRouter's free models have a per-day request quota per key. Wait for the daily reset, add credits (which also raises the free quota), or switch `OPENROUTER_MODEL` to another `:free` model. |
| Smoke: model step `HTTP 500 internal error` | API builds without the model-error mapping report provider failures as 500. `scripts/stack.sh logs api` shows the cause. |

`scripts/stack.sh up` only warns about a paid OpenRouter model; it never changes `OPENROUTER_MODEL` for you. After editing `.env`, rerun `scripts/stack.sh up` so the containers pick up the change.

The document platform's own extraction model is set by its `AI_PROVIDER`. `stack.sh` maps `LLM_PROVIDER=openai` or `gemini` to it, and `openrouter` only when that checkout supports OpenRouter; otherwise it uses `auto` (local extraction unless that platform has its own Gemini or OpenAI key). Set `DOC_AI_PROVIDER` to override.

## 1. Configure the model

The API fails fast at startup when no model key is set.

```bash
cp .env.example .env
```

Set one provider key in `.env`:

| Provider | Key | Model (default) | Base URL (default) |
| --- | --- | --- | --- |
| LLM Gateway (https://llmgateway.io) | `LLM_GATEWAY_API_KEY` | `LLM_GATEWAY_MODEL` (`gpt-4o-mini`) | `LLM_GATEWAY_BASE_URL` (`https://api.llmgateway.io/v1`) |
| OpenRouter (https://openrouter.ai) | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` (`openai/gpt-4o-mini`) | `OPENROUTER_BASE_URL` (`https://openrouter.ai/api/v1`) |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_MODEL` (`gpt-4o-mini`) | fixed |
| Google Gemini | `GEMINI_API_KEY` | `GEMINI_MODEL` (`gemini-2.5-flash`) | fixed |

Selection: when `LLM_PROVIDER` is `gateway`, `openrouter`, `openai` or `gemini`, that provider is used and its key is required. When `LLM_PROVIDER` is empty, the first provider with a key wins, in the order gateway, OpenRouter, OpenAI, Gemini. Any other `LLM_PROVIDER` value fails at startup.

OpenRouter model ids are provider-prefixed, for example `openai/gpt-4o-mini` or `anthropic/claude-haiku-4-5`.

`npm run dev` and `npm start` load `.env` from the repository root automatically. Variables already set in your shell take precedence over `.env`. Docker Compose reads the same file.

OpenRouter keys can carry a per-key credit limit. A key with a $0 limit returns `403 Key limit exceeded` for paid models; raise the limit at https://openrouter.ai/settings/keys or use a `:free` model id.

Never commit `.env`. Keys are never logged.

## 2. Start PostgreSQL

```bash
docker compose up -d postgres
```

This publishes PostgreSQL on `127.0.0.1:5433` (user `agent`, password `agent`, database `agents`). Use this URL for local development and tests:

```bash
export DATABASE_URL=postgresql://agent:agent@127.0.0.1:5433/agents
export TEST_DATABASE_URL=$DATABASE_URL
```

## 3. Start the agent API

Local development:

```bash
npm install
export DATABASE_URL=postgresql://agent:agent@127.0.0.1:5433/agents
export LLM_GATEWAY_API_KEY=...        # or OPENROUTER_API_KEY / OPENAI_API_KEY, from .env
export API_TOKENS='{"<32+ char token>":"owner-id"}'
export DOCUMENT_API_URL=http://localhost:3000/api/v1/
npm run dev                           # listens on PORT (default 3001)
curl http://127.0.0.1:3001/health
```

To run the whole API in Docker, set a provider key (see section 1), `API_TOKENS`, and the optional ExpensePilot settings in `.env`, then run `docker compose up --build -d`. The API is published on `127.0.0.1:3001` and the UI on `127.0.0.1:8081`.

## 4. ExpensePilot integration

Set these on the agent API (and in `.env` for Docker):

| Variable | Purpose |
| --- | --- |
| `AGENT_SHARED_SECRET` | HMAC secret shared with the ExpensePilot Worker. At least 32 characters. Enables the finance mount. |
| `EXPENSEPILOT_API_URL` | Worker tool endpoint, for example `http://127.0.0.1:8787/agent/tools/`. Must be an absolute http(s) URL without credentials. |

The finance agent takes the owner only from the signed token's `sub` claim. Tokens are short-lived (5 minutes maximum), and the API rejects any other issuer or audience.

### Cross-service test

The test starts the real ExpensePilot Worker in-process, so it needs a local checkout of the expense-tracker repository:

```bash
EXPENSEPILOT_PATH=/path/to/expense-tracker \
  node --import tsx --test backend/tests/expensepilot-cross-service.test.ts
```

Without `EXPENSEPILOT_PATH` this test is skipped.

## 5. Streaming

`POST /chat/messages` and `POST /chat/approvals/:id` return JSON by default. With `Accept: text/event-stream` they stream Server-Sent Events instead:

| Event | Data |
| --- | --- |
| `status` | `{"status":"running"}` first, then `{"node":"agent"}`, `{"node":"review"}` or `{"node":"execute","tool":"<tool name>"}` per step |
| `token` | `{"text":"..."}`: a piece of the answer as the model writes it |
| `result` | The final conversation view, identical to the JSON response and saved for retries |
| `error` | `{"error":"..."}` if execution failed after streaming started |

Tool results and tool-call arguments are never streamed. If the stream drops before `result`, reload the conversation: the saved state is authoritative. The chat UI uses this stream.

## 6. Execution metrics

Every chat and approval request records a metadata-only row in `agent_run_metrics`: request ID, agent, status, duration, model calls, tool calls, tool errors and token counts. Messages, tool arguments, owners and credentials are never stored or reported. The same fields are returned as `stats` in each conversation view.

Runs are capped at 12 model steps, 20 tool calls per message and 8 tool calls per model turn.

To also send these metrics to LangSmith, set `LANGSMITH_METADATA_TRACING=true` and `LANGSMITH_API_KEY` (optional `LANGSMITH_PROJECT`). Raw LangChain tracing stays disabled, and a reporting failure never fails the user's request.

## 7. Verify

```bash
npm run typecheck
TEST_DATABASE_URL=postgresql://agent:agent@127.0.0.1:5433/agents npm test
```

Some tests need an external checkout or database and are skipped without them:

| Test | Needs | Covers |
| --- | --- | --- |
| `document-platform.test.ts` | `DOCUMENT_PLATFORM_PATH`: a checkout of ai-document-intelligence-platform with `npm ci` run | Medical agent against the real document API and worker: upload, extract, approval, save, index, hybrid search, source download |
| `smoke.test.ts` | `DOCUMENT_PLATFORM_PATH` | `scripts/smoke.ts` and `scripts/stack.sh smoke` against the real document API and worker plus the agent API: all checks pass, a model quota failure (500 or 503) is a warning with exit 0, a token mismatch or a down service exits 1 |
| `expensepilot-cross-service.test.ts` | `EXPENSEPILOT_PATH`: a checkout of expense-tracker with `npm ci` run | ExpensePilot session, approval and owned transaction APIs |
| `checkpoint-postgres.test.ts` | `TEST_DATABASE_URL` | Pending approvals survive a restart |

```bash
DOCUMENT_PLATFORM_PATH=../ai-document-intelligence-platform \
EXPENSEPILOT_PATH=../expense-tracker \
TEST_DATABASE_URL=postgresql://agent:agent@127.0.0.1:5433/agents npm test
```

CI (`.github/workflows/ci.yml`) runs all of them. The ExpensePilot repository is private, so CI checks it out only when the `EXPENSEPILOT_REPO_TOKEN` secret (a read-only token for expense-tracker) is set.

Frontend end-to-end tests run with `npm run build:ui && npm run test:ui` (Playwright).
