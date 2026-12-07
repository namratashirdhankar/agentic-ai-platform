# Run and verify the integrated platform

## Compatible versions

Use the tips of both review stacks together. The agent platform CI checks the
Document Intelligence revision `f9b6ca93dd764d0ad76169507490c4aa44dbe5ef`.
The agent owns domain tools and workflows. Document Intelligence owns CRUD,
validation, OCR, document storage and retrieval. Only conversation/checkpoint
state is stored in the agent database.

## Configure privately

Copy `.env.example` to `.env` in each repository. Never commit real credentials.
Generate a random access token locally with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Set the same token-to-owner JSON mapping in `API_TOKENS` for both services:
`{"YOUR_RANDOM_TOKEN":"local-user"}`. Paste that token into the workspace login
screen. The token stays in browser memory. This is provisioned token access;
self-service registration and browser account login are not implemented.

| Setting | Where | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` or `OPENAI_API_KEY` | Agent platform | Real tool-calling model |
| `AI_PROVIDER` | Both services | `auto`, `gemini` or `openai`; auto prefers Gemini when configured |
| `GEMINI_API_KEY` or `OPENAI_API_KEY` | Document Intelligence | Structured prescription extraction |
| `OPENAI_API_KEY` | Document Intelligence API | Embedding generation; Gemini agent selection does not configure embeddings |
| `API_TOKENS` | Both services | Identical privately provisioned token-to-owner mappings |
| `S3_BUCKET`, `AWS_REGION` | Document Intelligence | Optional private source copies |
| AWS default-chain credentials or IAM role | Document Intelligence API | Read/write access to the selected test S3 bucket |
| `LANGSMITH_API_KEY`, `LANGSMITH_METADATA_TRACING=true` | Agent platform | Optional metadata-only reporting |

Keep raw LangChain/LangSmith tracing disabled. Only the explicitly whitelisted
execution metrics are eligible for optional external reporting.

## Docker setup

In Document Intelligence, start its stack:

```sh
docker compose up --build -d
```

In the agent platform, start this stack:

```sh
docker compose up --build -d
```

Open `http://localhost:8081`. The API is bound to `127.0.0.1:3001`, the agent
PostgreSQL development port to `127.0.0.1:5433`. Docker uses
`DOCUMENT_API_URL=http://host.docker.internal:3000/api/v1/` to reach the other
stack. If the services run on separate hosts, use the privately reachable
Document Intelligence API URL instead.

For host-based development, change `DOCUMENT_API_URL` in `.env` to
`http://localhost:3000/api/v1/`, start PostgreSQL, then run `npm run dev` and
`npm run ui` in separate terminals. The development command loads `.env`.
The frontend dev server is at `http://127.0.0.1:5173`.

## Verification already performed

The deployment PR's GitHub Actions run verifies all of the following without
cloud credentials:

- Type checking and backend/frontend production builds.
- Eleven integration tests, including the cross-repository synthetic workflow.
- Real PostgreSQL checkpoint persistence: pause for approval, close the saver,
  rebuild the graph and saver, then resume the write once.
- Three Chromium UI tests covering reviewed corrections, mobile layout and SSE.
- Docker Compose validation and API/frontend container builds.

The backend stack also passes its Node/Python tests and full Docker image/PDF
OCR flow. Synthetic model responses and SDK stubs do not establish live provider
accuracy, live S3 permissions or real-world handwriting extraction accuracy.

## Live verification checklist

Use synthetic records and a disposable S3 test bucket for these checks after
configuring the private settings above:

1. Open the workspace with a provisioned token; upload a clear synthetic
   prescription image or PDF. Observe processing and the extracted draft.
2. Confirm that missing fields remain unknown. Correct a documented field, then
   approve saving. Verify the record through natural-language search.
3. Upload another synthetic record; reject its proposed save and verify no
   second record appears.
4. Ask to compare two saved records. Verify the evidence and source references.
5. Ask to index a saved document, then search its text using semantic/hybrid
   retrieval. An embedding key is required separately from a Gemini agent key.
6. Open a source reference. With S3 configured, verify the object is private and
   encrypted and the authenticated source download works.
7. Repeat an access attempt with a second owner's token and confirm it is denied.
8. Restart the agent API while a write is pending, reopen the conversation and
   approve or reject it. The persisted review must survive the restart.

Do not report the live checks as passed until they have actually been executed.
Deployment to a public host, AWS/EKS deployment and live medical use are outside
the completed local/CI verification.

## Stack review and merge

Each feature PR targets the preceding branch. Review and integrate from the base
upward. Preserve feature commits. After merging a parent, retarget the next PR to
`main` and check its diff before merging. Squash-merging parents may require
rebasing descendants to avoid replaying already integrated changes. Neither
stack has been merged automatically.

## ExpensePilot shared agent

The optional `expensepilot` domain uses this same LangGraph runtime and durable
conversation/checkpoint database. ExpensePilot continues to own finance records,
validation, authorization, summaries and transaction audit/idempotency records.
The medical domain and its provisioned tokens remain separate.

Configure the agent platform privately:

```env
EXPENSEPILOT_API_URL=http://host.docker.internal:8787/agent/tools/
AGENT_SHARED_SECRET=the-same-random-32-or-more-character-secret-as-the-worker
```

`wrangler dev` listens on `localhost` only by default, so the API container
cannot reach it through `host.docker.internal`. For the Docker path, start the
ExpensePilot worker bound to all interfaces:

```bash
npx wrangler dev --ip 0.0.0.0 --port 8787
```

The `api` service in `docker-compose.yml` maps `host.docker.internal` to the
host gateway (`extra_hosts: [host.docker.internal:host-gateway]`), which Linux
needs because Docker Engine does not define that name itself. Binding to
`0.0.0.0` exposes the local worker on your network interfaces; use it only on a
trusted network, or firewall port 8787.

Alternatively run the agent API on the host (`npm run dev`) and keep the default
`wrangler dev` binding, with
`EXPENSEPILOT_API_URL=http://127.0.0.1:8787/agent/tools/`. The URL must be an
absolute `http:` or `https:` URL; an invalid value fails startup. In ExpensePilot configure the agent service
URL and the same server-only shared secret as described in that repository.
`docker compose` forwards the optional settings to the API container. Configure
both or neither; a partial configuration fails startup. Select the model with
the existing `AI_PROVIDER`, `GEMINI_API_KEY` or `OPENAI_API_KEY` settings. The
ExpensePilot UI never needs a model key or the shared secret.

ExpensePilot authenticates the normal signed-in session and proxies the chat
requests to `/expensepilot/chat/*`. It supplies a signed, short-lived HS256 JWT
whose subject is the server-derived user ID, issuer is `expensepilot`, audience is
`expensepilot-agent`, and maximum lifetime is five minutes. The finance namespace
checks this token and scopes conversations to `expensepilot:<subject>`. These
tokens are rejected by the medical API, and the finance namespace does not expose
medical document routes. Tool calls forward the delegated token to ExpensePilot's
fixed `/agent/tools/` business API; the model cannot choose another host or owner.

Finance tools support finding transactions, reading exact records, obtaining
owned category/account options, server-computed date/category summaries, and
proposing plain expense/income/investment creation, correction and deletion.
Every write interrupts before execution for approval or rejection in ExpensePilot.
Update/delete proposals carry the current version and the exact record ID; these
cannot be changed by an approval request. Finance approval requests must include
the exact `interruptId` and `callId` from the pending card, plus a fresh UUID
`requestId` and explicit `approved` boolean. An old interrupt cannot approve a
later proposal even when a model reuses a tool-call ID. Split bills, transfers, settlements and
refunds are not mutated through these plain-transaction tools.

A runtime-generated, persisted call identity produces each write's operation ID,
so checkpoint replays reuse the same business operation key. User/model input
cannot choose this key. Conversation request IDs are also deduplicated by the
existing platform store. Operation keys are retained by the business service,
which must enforce the unique key and version checks transactionally.

Finance prompts and bounded tool results are sent to the configured model. Raw
tracing remains disabled; only whitelisted execution metrics may be reported.
Use HTTPS for any service connection outside local development, and keep both
API endpoints private where practical.

Run `npm test`, `npm run typecheck`, `npm run build` and `npm run build:ui` for the
local checks. Finance tests use scripted models and synthetic records. They do
not establish live model accuracy or verify a deployed Worker's secrets/OAuth.

The ExpensePilot cross-service test
(`backend/tests/expensepilot-cross-service.test.ts`) imports the real Worker and
its migrations from a local ExpensePilot checkout. It is skipped unless
`EXPENSEPILOT_PATH` is set, and CI does not set it yet (the Worker's agent
endpoints are not on a pinned ExpensePilot commit). Run it manually before
merging changes to either side of the contract:

```bash
npm ci --prefix /path/to/expense-tracker   # once, for the Worker's dependencies
EXPENSEPILOT_PATH=/path/to/expense-tracker \
  node --import tsx --test backend/tests/expensepilot-cross-service.test.ts
```

It needs Node 22.13 or later (unflagged `node:sqlite`). A "skipped" result means the
contract was not checked.
