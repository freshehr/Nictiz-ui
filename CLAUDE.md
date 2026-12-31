# freshehr-nictiz-ui — working notes for Claude

## Dev commands (run in `app/`)

| Command | What it does |
|---|---|
| `npm run dev` | BFF (`:3001`) + vite (`:5173`) together |
| `npm test` | vitest unit suite (~320 tests, no backend needed) |
| `npm run register` | registers `nictiz-ui-svc`, the `openfhir.map` scope, the tenant mapper and the demo user in Keycloak — **idempotent, mandatory once per fresh stack**; without it every BFF call 401s |
| `npm run seed` | demo patients + compositions; guards its own prereqs (backends healthy, "EPS Patient Summary" template present). `-- --org org-b` seeds another organisation |
| `npm run test:e2e` | Playwright (~40 specs incl. `@stack`); reuses a running dev server. Only the organisation specs: `npx playwright test organisations --no-deps` |
| `npm run stack:verify` | **the one-command gate**: unit tests → stack preflight → register → dev server → seed → full e2e |

## Stack dependency

Everything backend-facing uses the stack repo's **dev-bypass ports**, which
exist ONLY via `freshehr-open-health-stack/docker/docker-compose.override.yml`:
8080 hapi · 8081 keycloak · 8082 ehrbase · 8083 openfhir. Bring the stack up
first:

```bash
cd ../freshehr-open-health-stack
make up && make template && make bootstrap && make verify
```

**On a federated stack**, give `npm run dev` and `npm run stack:verify` the same
switch as the stack: `FEDERATION=1` (organisations A and B) or `BETTER=1` (also C,
on Better). Without it the app asks HAPI for `/fhir/Patient`, which answers 400
there. EHRbase 2 and Better have no bypass port; the BFF reaches them through the
stack's nginx on `https://localhost`. If the stack runs from another checkout, set
`OPENEHR_CA_FILE` to its `docker/nginx/certs/tls.crt`. See README, "Working as more
than one organisation".

## Test tag convention

- `@stack` in a Playwright test title = needs the real stack + seeded data.
- `npx playwright test --grep-invert @stack` = the 2-test no-backend smoke.

## Coverage gap (known, documented — don't "fix" silently)

The e2e path goes through the dev-bypass ports (except for EHRbase 2 and Better,
which are only reachable through nginx), so the nginx + oauth2-proxy **edge** path is
never exercised here for HAPI, openFHIR and the first EHRbase. Edge coverage lives in the stack repo:
`make smoke` (auth matrix) and `make verify` (data plane through nginx).
