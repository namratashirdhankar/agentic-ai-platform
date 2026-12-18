# Agentic AI Platform

Reusable TypeScript agent runtime. Domain agents own their tools and workflows and consume business APIs from independently deployed services.

- **Medical records**: prescription search, document extraction and the chat UI.
- **ExpensePilot finance**: create, find, edit, delete and categorize transactions and summarize spending. Ownership comes only from the signed delegation token.

All writes go through the same durable human-approval step with checkpoints and idempotent operation IDs. Models run through LLM Gateway, OpenRouter, OpenAI or Gemini.

Setup, configuration, the cross-service test and verification steps are in [docs/SETUP.md](docs/SETUP.md).
