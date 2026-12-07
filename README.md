# Agentic AI Platform

Reusable TypeScript agent runtime. Domain agents own their tools and workflows and consume business APIs from independently deployed services. Domains include medical document records and ExpensePilot transactions. ExpensePilot uses signed, short-lived session delegation and the same durable human-approval runtime.

Implementation proceeds on one feature branch per capability. See feature branches and pull requests for current work.

## Setup and verification

See [the integrated setup guide](docs/SETUP.md) for private configuration, Docker
startup, local development, verified CI coverage and the remaining live-cloud
checks. Feature PRs form a stack; review from the base upward.
