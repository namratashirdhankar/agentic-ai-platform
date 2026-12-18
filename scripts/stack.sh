#!/usr/bin/env bash
# Runs the full medical stack with Docker: the document platform (ai-document-intelligence-platform) and this agent platform.
#
#   scripts/stack.sh up                 build and start both stacks, wait until healthy, print URLs and the access token
#   scripts/stack.sh down [--volumes]   stop both stacks (--volumes also deletes their databases and uploads)
#   scripts/stack.sh status             containers and health of both stacks
#   scripts/stack.sh logs [target] [docker compose logs options]
#                                       target: agent | doc | <service> | agent:<service> | doc:<service>
#   scripts/stack.sh token              print the access token to paste into the UI
#   scripts/stack.sh smoke              end-to-end check of the running stack (scripts/smoke.ts), as the separate owner smoke-test
#
# Settings (environment): DOCUMENT_PLATFORM_PATH (default ../ai-document-intelligence-platform), STACK_WAIT_SECONDS (default 300),
# DOC_AI_PROVIDER (force the document platform's AI_PROVIDER), STACK_DOCUMENT_API_URL (document API URL as seen from the agent container),
# STACK_DOC_PROJECT / STACK_AGENT_PROJECT (Compose project names, default medical-docs / medical-agent).
# Secret values from .env are never printed. Works with macOS bash 3.2.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
STACK_DIR=${STACK_DIR:-$ROOT/.stack}
DOC_ROOT=${DOCUMENT_PLATFORM_PATH:-$ROOT/../ai-document-intelligence-platform}
DOCKER=${DOCKER:-docker}
WAIT_SECONDS=${STACK_WAIT_SECONDS:-300}
DOC_API=${STACK_DOC_URL:-http://127.0.0.1:3000}
DOC_UI=${STACK_DOC_UI_URL:-http://127.0.0.1:8080}
AGENT_API=${STACK_AGENT_URL:-http://127.0.0.1:3001}
AGENT_UI=${STACK_UI_URL:-http://127.0.0.1:8081}
TOKEN_FILE=$STACK_DIR/token
SMOKE_TOKEN_FILE=$STACK_DIR/smoke-token
# Fixed, distinct project names, so the two stacks never share containers or volumes whatever their directory names are.
DOC_PROJECT=${STACK_DOC_PROJECT:-medical-docs}
AGENT_PROJECT=${STACK_AGENT_PROJECT:-medical-agent}

# Values exported in the shell take precedence over env files in Compose. The stacks' own settings must not come from the shell:
# API_TOKENS and DOCUMENT_API_URL are owned by this script (a shell export of DOCUMENT_API_URL=http://localhost:3000/..., as used
# for `npm run dev`, would break the container); DATABASE_URL, REDIS_URL, UPLOAD_DIR, OCR_URL, LLM_URL and PORT from a local dev
# shell would point the document containers at the host; COMPOSE_* would change the project or the files.
unset API_TOKENS DOCUMENT_API_URL DATABASE_URL REDIS_URL UPLOAD_DIR OCR_URL LLM_URL PORT \
  COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR
# DOC_AI_PROVIDER is written to the generated env file; a shell AI_PROVIDER would win over it.
if [ -n "${DOC_AI_PROVIDER:-}" ]; then unset AI_PROVIDER; fi

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

require_docker() {
  command -v "$DOCKER" >/dev/null 2>&1 || fail "docker was not found on PATH.
  Install Docker Desktop for Mac: https://www.docker.com/products/docker-desktop/ (or: brew install --cask docker),
  open it once so it finishes setup, then run: scripts/stack.sh up"
  local version major minor
  version=$("$DOCKER" compose version --short 2>/dev/null | sed -n 's/^v\{0,1\}\([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1) || true
  [ -n "$version" ] || fail "'docker compose' (Compose v2) is not available. Update Docker Desktop."
  # Several --env-file flags (used to layer the generated settings over .env) need Compose 2.17 or later.
  major=${version%%.*}; minor=${version#*.}
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 17 ]; }; then fail "Docker Compose $version is too old (2.17+ needed). Update Docker Desktop."; fi
  "$DOCKER" info >/dev/null 2>&1 || fail "the Docker engine is not running. Start Docker Desktop, wait until it says 'running', then retry."
}

require_doc_root() {
  [ -f "$DOC_ROOT/docker-compose.yml" ] || fail "document platform not found at $DOC_ROOT
  Clone it next to this repository (git clone https://github.com/namratashirdhankar/ai-document-intelligence-platform ../ai-document-intelligence-platform)
  or set DOCUMENT_PLATFORM_PATH=/path/to/ai-document-intelligence-platform"
  DOC_ROOT=$(cd "$DOC_ROOT" && pwd -P)
}

check_projects() {
  for name in "$DOC_PROJECT" "$AGENT_PROJECT"; do
    case "$name" in ''|[!a-z0-9]*|*[!a-z0-9_-]*) fail "invalid Compose project name '$name' (lowercase letters, digits, - and _)";; esac
  done
  [ "$DOC_PROJECT" != "$AGENT_PROJECT" ] || fail "STACK_DOC_PROJECT and STACK_AGENT_PROJECT must differ"
}

# Compose invocations, each with its own fixed project name. Generated env files come last so they win over each repo's .env.
agent_compose() {
  set -- -p "$AGENT_PROJECT" --project-directory "$ROOT" -f "$ROOT/docker-compose.yml" "$@"
  if [ -f "$STACK_DIR/agent.env" ]; then
    if [ -f "$ROOT/.env" ]; then set -- --env-file "$ROOT/.env" --env-file "$STACK_DIR/agent.env" "$@"; else set -- --env-file "$STACK_DIR/agent.env" "$@"; fi
  fi
  "$DOCKER" compose "$@"
}
doc_compose() {
  set -- -p "$DOC_PROJECT" --project-directory "$DOC_ROOT" -f "$DOC_ROOT/docker-compose.yml" "$@"
  if [ -f "$STACK_DIR/document-platform.env" ]; then
    if [ -f "$DOC_ROOT/.env" ]; then set -- --env-file "$DOC_ROOT/.env" --env-file "$STACK_DIR/document-platform.env" "$@"
    else set -- --env-file "$STACK_DIR/document-platform.env" "$@"; fi
  fi
  "$DOCKER" compose "$@"
}

# Earlier versions of this script (and plain `docker compose` in a repo) used the directory name as the project name.
legacy_project() { basename "$1" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-' | sed 's/^[^a-z0-9]*//'; }
# Prints the legacy project name when it differs from the current one and has containers. Args: dir current-project
legacy_with_containers() {
  local name ids; name=$(legacy_project "$1")
  if [ -z "$name" ] || [ "$name" = "$2" ]; then return 0; fi
  ids=$("$DOCKER" compose -p "$name" --project-directory "$1" -f "$1/docker-compose.yml" ps -a -q 2>/dev/null || true)
  if [ -n "$ids" ]; then printf '%s\n' "$name"; fi
}
# Stops (never deletes the volumes of) stacks started under the old project names, which would hold the same ports.
stop_legacy() {
  local dir project name pair
  for pair in "$DOC_ROOT|$DOC_PROJECT|STACK_DOC_PROJECT" "$ROOT|$AGENT_PROJECT|STACK_AGENT_PROJECT"; do
    dir=${pair%%|*}; project=${pair#*|}; project=${project%%|*}
    name=$(legacy_with_containers "$dir" "$project")
    [ -n "$name" ] || continue
    say "Stopping containers of Compose project '$name' (started by an earlier stack.sh or plain docker compose in $dir)."
    say "  Its data volumes are kept. To keep using them instead of '$project', run: ${pair##*|}=$name scripts/stack.sh up"
    "$DOCKER" compose -p "$name" --project-directory "$dir" -f "$dir/docker-compose.yml" down
  done
}

# HTTP status of a URL, or 000 when nothing answers.
http_status() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" 2>/dev/null || true; }

wait_for() { # name url compose-function service
  local name=$1 url=$2 deadline code now
  now=$(date +%s); deadline=$(( now + WAIT_SECONDS ))
  printf 'Waiting for %s (%s) ' "$name" "$url"
  while :; do
    code=$(http_status "$url")
    if [ "$code" = 200 ]; then say ' ok'; return 0; fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      say ' timed out'
      say "$name did not become healthy within ${WAIT_SECONDS}s (last HTTP status: $code). Container state and recent logs:"
      "$3" ps || true
      "$3" logs --tail 60 "$4" || true
      return 1
    fi
    printf '.'; sleep 3
  done
}

# Warn when a port this stack publishes is held by something other than Docker (for example `npm run dev` on 3001).
check_ports() {
  command -v lsof >/dev/null 2>&1 || return 0
  local port holder
  for port in 3000 3001 8080 8081 5433; do
    holder=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" (pid "$2")"}' || true)
    case "$holder" in
      ''|com.docke*|docker*|vpnkit*|Docker*) ;;
      *) say "WARNING: port $port is in use by $holder. Stop it, or Docker cannot publish the stack on that port." ;;
    esac
  done
}

prepare_env() {
  command -v node >/dev/null 2>&1 || fail "node (22+) is required to prepare the configuration. Install it from https://nodejs.org or: brew install node"
  STACK_ROOT=$ROOT STACK_DIR=$STACK_DIR STACK_DOC_ROOT=$DOC_ROOT node "$ROOT/scripts/stack-env.mjs"
}

read_token() {
  [ -s "$TOKEN_FILE" ] || fail "no access token yet. Run: scripts/stack.sh up"
  tr -d '[:space:]' < "$TOKEN_FILE"
}

cmd_up() {
  check_projects
  require_docker
  require_doc_root
  command -v curl >/dev/null 2>&1 || fail "curl is required"
  prepare_env
  stop_legacy
  check_ports
  say "Starting the document platform ($DOC_ROOT)..."
  doc_compose up -d --build
  wait_for "document API" "$DOC_API/health" doc_compose api
  say "Starting the agent platform ($ROOT)..."
  agent_compose up -d --build
  wait_for "agent API" "$AGENT_API/health" agent_compose api
  wait_for "agent UI" "$AGENT_UI/" agent_compose frontend
  if [ "$(http_status "$DOC_UI/")" != 200 ]; then say "WARNING: the document platform UI ($DOC_UI) is not answering yet; the medical agent does not need it."; fi
  local token; token=$(read_token)
  cat <<EOF

The medical stack is running.
  Medical agent UI:      $AGENT_UI
  Document platform UI:  $DOC_UI
  Agent API:             $AGENT_API   (health: $AGENT_API/health)
  Document API:          $DOC_API   (health: $DOC_API/health)

Access token (paste it into the UI when asked; same token for both APIs; owner local-user):
  $token

Next: scripts/stack.sh smoke     (end-to-end check; runs as the separate owner smoke-test, never as you)
      scripts/stack.sh logs api  (agent API logs)    scripts/stack.sh down   (stop)
EOF
}

cmd_down() {
  check_projects
  require_docker
  local volumes="" name
  if [ "${1:-}" = "--volumes" ] || [ "${1:-}" = "-v" ]; then volumes="--volumes"; fi
  agent_compose down ${volumes:+"$volumes"}
  name=$(legacy_with_containers "$ROOT" "$AGENT_PROJECT")
  if [ -n "$name" ]; then say "Also stopping project '$name' (earlier stack.sh); its volumes are kept."; "$DOCKER" compose -p "$name" --project-directory "$ROOT" -f "$ROOT/docker-compose.yml" down; fi
  if [ -f "$DOC_ROOT/docker-compose.yml" ]; then
    DOC_ROOT=$(cd "$DOC_ROOT" && pwd -P); doc_compose down ${volumes:+"$volumes"}
    name=$(legacy_with_containers "$DOC_ROOT" "$DOC_PROJECT")
    if [ -n "$name" ]; then say "Also stopping project '$name' (earlier stack.sh); its volumes are kept."; "$DOCKER" compose -p "$name" --project-directory "$DOC_ROOT" -f "$DOC_ROOT/docker-compose.yml" down; fi
  else say "Document platform not found at $DOC_ROOT; skipped."; fi
}

cmd_status() {
  check_projects
  require_docker
  require_doc_root
  local name pair
  say "== Document platform ($DOC_ROOT, project $DOC_PROJECT)"; doc_compose ps || true
  say ""; say "== Agent platform ($ROOT, project $AGENT_PROJECT)"; agent_compose ps || true
  for pair in "$DOC_ROOT|$DOC_PROJECT" "$ROOT|$AGENT_PROJECT"; do
    name=$(legacy_with_containers "${pair%%|*}" "${pair#*|}")
    if [ -n "$name" ]; then say ""; say "NOTE: project '$name' (earlier stack.sh or plain docker compose) also has containers; scripts/stack.sh up or down stops them."; fi
  done
  say ""; say "== Health"
  local url code
  for pair in "document API|$DOC_API/health" "document UI|$DOC_UI/" "agent API|$AGENT_API/health" "agent UI|$AGENT_UI/"; do
    name=${pair%%|*}; url=${pair#*|}; code=$(http_status "$url")
    if [ "$code" = 200 ]; then say "  ok    $name  $url"; else say "  DOWN  $name  $url (HTTP $code)"; fi
  done
}

cmd_logs() {
  check_projects
  require_docker
  local target=${1:-all}
  if [ $# -gt 0 ]; then shift; fi
  case "$target" in
    all) require_doc_root; doc_compose logs --tail 100 "$@"; agent_compose logs --tail 100 "$@" ;;
    agent) agent_compose logs --tail 200 "$@" ;;
    doc) require_doc_root; doc_compose logs --tail 200 "$@" ;;
    agent:*) agent_compose logs --tail 200 "$@" "${target#agent:}" ;;
    doc:*) require_doc_root; doc_compose logs --tail 200 "$@" "${target#doc:}" ;;
    # Names that exist only in the document platform; api, postgres and frontend default to the agent stack.
    worker|redis|ocr-service|llm-service) require_doc_root; doc_compose logs --tail 200 "$@" "$target" ;;
    -*) agent_compose logs --tail 200 "$target" "$@" ;;
    *) agent_compose logs --tail 200 "$@" "$target" ;;
  esac
}

# Runs as the smoke-test owner (STACK_DIR/smoke-token), never with your token, so your records are never touched.
cmd_smoke() {
  [ -d "$ROOT/node_modules/tsx" ] || fail "dependencies are missing. Run: npm install"
  command -v node >/dev/null 2>&1 || fail "node (22+) is required. Install it from https://nodejs.org or: brew install node"
  [ -s "$SMOKE_TOKEN_FILE" ] || fail "no smoke test token yet ($SMOKE_TOKEN_FILE). Run: scripts/stack.sh up"
  local token; token=$(tr -d '[:space:]' < "$SMOKE_TOKEN_FILE")
  # `--import tsx` resolves from the working directory, so run from the repository whatever the caller's directory is.
  cd "$ROOT"
  SMOKE_TOKEN=$token SMOKE_DOCUMENT_URL=${SMOKE_DOCUMENT_URL:-$DOC_API} SMOKE_AGENT_URL=${SMOKE_AGENT_URL:-$AGENT_API} SMOKE_UI_URL=${SMOKE_UI_URL:-$AGENT_UI} \
    node --import tsx "$ROOT/scripts/smoke.ts"
}

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }

subcommand=${1:-help}
if [ $# -gt 0 ]; then shift; fi
case "$subcommand" in
  up) cmd_up ;;
  down) cmd_down "$@" ;;
  status|ps) cmd_status ;;
  logs) cmd_logs "$@" ;;
  token) read_token; echo ;;
  smoke) cmd_smoke ;;
  help|-h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
