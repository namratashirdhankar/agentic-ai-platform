# Setup

The agent platform runs a LangGraph agent API backed by PostgreSQL. Two domains are served:

- **Medical** (`/chat/...`): prescription records, document upload proxy and the medical chat UI.
- **ExpensePilot finance** (`/expensepilot/chat/...`): transactions, categories and spending summaries. Mounted only when `AGENT_SHARED_SECRET` is set. The ExpensePilot Worker proxies `/agent/platform` to it.

Every write (create, update, delete) pauses for human approval. Model calls go through **LLM Gateway**. No OpenAI key is required.

## 1. Configure the model

The API fails fast at startup when no model key is set.

```bash
cp .env.example .env
```

Set in `.env`:

- `LLM_GATEWAY_API_KEY`: required. Get a key from LLM Gateway (https://llmgateway.io).
- `LLM_GATEWAY_MODEL`: optional, default `gpt-4o-mini`.
- `LLM_GATEWAY_BASE_URL`: optional, default `https://api.llmgateway.io/v1`.
- `OPENAI_API_KEY`: leave empty. It is only a fallback when the gateway key is absent.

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
export LLM_GATEWAY_API_KEY=...        # from .env
export API_TOKENS='{"<32+ char token>":"owner-id"}'
export DOCUMENT_API_URL=http://localhost:3000/api/v1/
npm run dev                           # listens on PORT (default 3001)
curl http://127.0.0.1:3001/health
```

To run the whole API in Docker, set `LLM_GATEWAY_API_KEY`, `API_TOKENS`, and the optional ExpensePilot settings in `.env`, then run `docker compose up --build -d`. The API is published on `127.0.0.1:3001` and the UI on `127.0.0.1:8081`.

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

## 5. Verify

```bash
npm run typecheck
TEST_DATABASE_URL=postgresql://agent:agent@127.0.0.1:5433/agents npm test
```

Skipped tests:

- `expensepilot-cross-service.test.ts` is skipped unless `EXPENSEPILOT_PATH` is set.

Frontend end-to-end tests run with `npm run build:ui && npm run test:ui` (Playwright).
