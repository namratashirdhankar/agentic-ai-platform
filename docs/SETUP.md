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
