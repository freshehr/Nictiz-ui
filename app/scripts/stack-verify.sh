#!/usr/bin/env bash
# One-command gate against the real stack: unit tests, client registration,
# seed, and the full Playwright e2e suite (incl. every @stack spec).
#
# Run it after any stack upgrade: cd app && npm run stack:verify
#
# Prereq: the sibling stack repo must be up AND green first —
#   cd ../freshehr-open-health-stack && make up && make template && make bootstrap && make verify
#
# On a federated stack, pass the switch the stack was started with (or have it in
# the .env at the repository root): FEDERATION=1 or BETTER=1. The default
# organisation then gets the seed and the full suite, and every organisation gets
# the specs in organisations.spec.ts.
#
# PORT and VITE_PORT move the dev server, so a second checkout can run this too.
#
# Coverage note: everything here uses the stack's DIRECT dev-bypass ports
# (docker-compose.override.yml), so the nginx + oauth2-proxy EDGE path is NOT
# exercised — that path is covered by the stack repo's `make smoke`/`make verify`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

export PORT="${PORT:-3001}" VITE_PORT="${VITE_PORT:-5173}"
BFF="http://localhost:$PORT"
UI="http://localhost:$VITE_PORT"
# What the BFF, vite, the seed and Playwright each call these two.
export BFF_URL="$BFF" BFF_BASE="$BFF" CORS_ORIGIN="$UI" PW_BASE_URL="$UI"
DEV_LOG="/tmp/nictiz-ui-dev-$PORT.log"

DEV_PID=""
cleanup() {
  # Kill the dev server ONLY if this script started it; leave a pre-existing one alone.
  if [ -n "$DEV_PID" ]; then
    # The whole process group: npm doesn't pass the signal on to vite and the BFF,
    # and a server left behind would be reused by the next run.
    kill -- "-$DEV_PID" 2>/dev/null || true
    wait "$DEV_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

step() { printf '\n── %s ──────────────────────────────────────────\n' "$*"; }

# NB: on connection failure curl still prints 000 via -w and THEN exits
# non-zero — appending a fallback via `|| echo` would yield "000000".
http_code() { local c; c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null) || true; echo "${c:-000}"; }

# ── 1. Dependencies ──────────────────────────────────────────────────────────
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  step "npm ci (node_modules missing or stale)"
  npm ci
fi

# ── 2. Unit tests (no backend needed — fail fast before touching the stack) ──
step "unit tests (vitest)"
npm test

# ── 3. Stack preflight: the dev-bypass ports must answer ─────────────────────
# These ports exist ONLY via the stack's docker/docker-compose.override.yml
# (8080 hapi · 8081 keycloak · 8082 ehrbase · 8083 openfhir).
step "stack preflight (dev-bypass ports)"
preflight_fail=0
check_port() { # <label> <url> <accept-codes-regex>
  local code; code=$(http_code "$2")
  if printf '%s' "$code" | grep -qE "$3"; then
    printf '  up    %-34s HTTP %s\n' "$1" "$code"
  else
    printf '  DOWN  %-34s HTTP %s\n' "$1" "$code"
    preflight_fail=1
  fi
}
check_port "keycloak :8081 OIDC discovery" "http://localhost:8081/auth/realms/freshehr/.well-known/openid-configuration" '^200$'
check_port "hapi :8080 /fhir/metadata"     "http://localhost:8080/fhir/metadata" '^200$'
# The organisations, read the way the BFF reads them. /metadata answers with or
# without tenants, so it is a search that shows whether the stack runs in the
# mode asked for here: with tenants, /fhir/Patient is a 400; without, /fhir/org-a
# is a 404.
organisations=$(npx tsx -e '
  import dotenv from "dotenv";
  import { organisationsFrom } from "./server/organisation";
  dotenv.config({ path: "../.env" });
  for (const o of organisationsFrom(process.env)) console.log(o.id, o.fhirBase);
')
while read -r id fhir_base; do
  check_port "patients of organisation $id" "$fhir_base/Patient?_summary=count" '^200$'
done <<<"$organisations"
# EHRbase and openFHIR validate tokens natively even on the bypass ports — a
# bare 401 still proves the service is up; 000 means the port is dead.
check_port "ehrbase :8082 /rest/status"    "http://localhost:8082/ehrbase/rest/status" '^(200|401)$'
check_port "openfhir :8083 /health"        "http://localhost:8083/health" '^200$'
if [ "$preflight_fail" = 1 ]; then
  cat >&2 <<'EOF'

FATAL: stack dev-bypass ports not answering. These ports exist ONLY via the
stack repo's docker/docker-compose.override.yml. Bring the stack up first:

  cd ../../freshehr-open-health-stack
  make up && make template && make bootstrap && make verify

If only "patients of organisation …" is down, the stack and this command run in
different modes. Use the same FEDERATION=1 or BETTER=1 (or neither) for both.

EOF
  exit 1
fi

# ── 4. Client registration (idempotent, mandatory once per fresh stack) ──────
# Creates nictiz-ui-svc, the openfhir.map scope, the tenant mapper and the
# demo user — without it every BFF call to the stack 401s.
step "npm run register"
npm run register

# ── 5. Dev server (BFF + vite) ───────────────────────────────────────────────
step "dev server"
if [ "$(http_code "$UI")" != 000 ]; then
  # Reuse only a COMPLETE dev server (vite + BFF). A live UI with a dead
  # BFF is a stale/half-alive leftover we can neither kill (not ours) nor
  # replace (port conflict) — bail out with instructions instead of hanging.
  if [ "$(http_code "$BFF/api/health")" = 200 ]; then
    echo "  reusing dev server already listening on $UI (+ BFF $BFF)"
  else
    echo "FATAL: something answers on $UI but the BFF $BFF does not — a stale dev server?" >&2
    echo "Stop whatever owns $UI (or fix its BFF) and re-run." >&2
    exit 1
  fi
else
  set -m # gives it a process group of its own, see cleanup
  npm run dev >"$DEV_LOG" 2>&1 &
  DEV_PID=$!
  set +m
  echo "  started npm run dev (pid $DEV_PID, log $DEV_LOG)"
fi
deadline=$(( $(date +%s) + 120 ))
until [ "$(http_code "$BFF/api/health")" = 200 ] && [ "$(http_code "$UI")" != 000 ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "FATAL: dev server not up within 120s (see $DEV_LOG)" >&2
    exit 1
  fi
  sleep 2
done
echo "  BFF $BFF + vite $UI answering"

# A server that was already running may have been started for another mode.
expected=$(cut -d' ' -f1 <<<"$organisations" | paste -sd' ')
running=$(curl -s --max-time 10 "$BFF/api/organisations" |
  node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).organisations.map((o) => o.id).join(" ")' 2>/dev/null) || true
if [ "$running" != "$expected" ]; then
  echo "FATAL: the dev server on $UI works as \"${running:-unknown}\", expected \"$expected\"." >&2
  echo "Restart it with the same FEDERATION / BETTER, or pick other ports with PORT and VITE_PORT." >&2
  exit 1
fi
down=$(curl -s --max-time 30 "$BFF/api/health" |
  node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).organisations.filter((o) => o.openehr !== "up").map((o) => o.id).join(" ")')
if [ -n "$down" ]; then
  echo "FATAL: the openEHR server of these organisations is not reachable: $down" >&2
  echo "EHRbase 2 and Better go through the stack's nginx; its certificate is OPENEHR_CA_FILE." >&2
  exit 1
fi
echo "  organisations: $running"

# ── 6. Seed demo data (guards its own prereqs: health + EPS template) ────────
step "npm run seed"
npm run seed

# ── 7. Playwright e2e (reuses the running dev server) ────────────────────────
step "npm run test:e2e"
npm run test:e2e

echo
echo "stack-verify: all green."
