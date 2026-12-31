# freshehr-nictiz-ui

A small clinical workspace over openEHR: a FHIR patient list, a per-patient
composition browser grouped by template, a hand-written Medblocks form for the
**EPS Patient Summary** template, the FHIR patient summary openFHIR maps each
saved composition to, a region view of a patient's compositions at every
organisation, and a technical/settings view. Hand-written forms on Medblocks UI
("Track B") are the outcome of a dedicated evaluation.

## Running it

Needs Node 22.19 or later and the local stack, from
[`freshehr-open-health-stack`](https://github.com/freshehr/Open-health-stack)
(the "stack repo"): HAPI FHIR on `:8080`, Keycloak on `:8081`, EHRbase on
`:8082` and openFHIR on `:8083`. Bring it up there with
`make up && make template && make bootstrap && make verify`.

```bash
cp .env.example .env          # defaults match the local stack
cd app && npm install
npm ls @shoelace-style/shoelace   # must show exactly one copy

npm run register              # once per fresh stack — registers this app's
                              # OIDC clients in the local Keycloak realm
npm run dev                   # BFF :3001 + Vite :5173
npm run seed                  # once — creates the demo patients
```

Then open http://localhost:5173.

| Command | What it does |
|---|---|
| `npm run dev` | BFF and Vite together |
| `npm run register` | Registers `nictiz-ui-svc`/`nictiz-ui` + the demo user in the local Keycloak (idempotent; the stack repo stays agnostic of this app) |
| `npm run seed` | Creates 6 demo patients, each with a linked EHR and one composition. `-- --org org-b` does it at another organisation |
| `npm test` | Unit tests — no backend needed |
| `npm run test:e2e` | Browser tests — needs the stack up and seeded |
| `npm run build` | Typecheck and production build |
| `npm run stack:verify` | The one-command gate: unit tests, stack preflight, register, dev server, seed, full browser suite |

### Working as more than one organisation

The stack can run up to three openEHR servers. Each belongs to an organisation
with patients of its own, a tenant in HAPI:

| Organisation | openEHR server | Patients | Runs with |
|---|---|---|---|
| A (`org-a`), the default | EHRbase | `/fhir/org-a` | `FEDERATION=1` |
| B (`org-b`) | EHRbase 2 | `/fhir/org-b` | `FEDERATION=1` |
| C (`org-c`) | Better | `/fhir/org-c` | `BETTER=1` |

Start this app with the switch the stack was started with, or put it in `.env`:

```bash
BETTER=1 npm run dev                # A, B and C; FEDERATION=1 is A and B
npm run seed -- --org org-c         # demo patients at C as well
BETTER=1 npm run stack:verify
```

A bar at the top then says which organisation you work as, and switches
(`?org=org-b` in the address). A patient's page gains a tab with their
compositions at every organisation, read through Unio by BSN. Without a switch
there is one organisation and no bar. Three things to know:

- Unio remembers who has which EHR for a minute, so a registration at another
  organisation can take that long to show up.
- A patient without a BSN can't be found at other organisations.
- EHRbase 2 and Better have no port on the host. The BFF calls them through the
  stack's nginx and trusts its certificate through `OPENEHR_CA_FILE` (see
  `.env.example`). Restart the BFF after the stack renews that certificate.

## Security

**The app authenticates nobody itself.** The BFF talks to EHRbase and openFHIR
as one shared service account (`nictiz-ui-svc`) and applies no per-user access
control. Whoever reaches it can read and write every record.

- **Locally there is no gate.** Do not expose port 3001 beyond localhost.
- **Deployed, the gate is the ingress.** Every request goes through
  oauth2-proxy and a Keycloak login, and the BFF refuses anything that did not
  (`REQUIRE_AUTH`), so a misconfigured ingress fails closed. The layers are in
  the [chart README](charts/nictiz-ui/README.md#how-the-auth-layers-fit).
- **No authorisation, no audit trail.** `composer` records the person who
  logged in, but every account has the same full access. Both are needed
  before this touches real patient data.

Demo patients from `npm run seed` are fictional: tagged `data-origin = demo`,
with BSNs from the reserved `999…` test range.

## Deploying

The app runs alongside the stack: same k3s cluster on Hetzner, same
`health-stack` namespace, its own Helm release and hostname. Topology,
one-time setup, install and verify are in the
[chart README](charts/nictiz-ui/README.md).

## Releasing

Bump three files, tag, wait for the image, `helm upgrade`. The steps and what
goes wrong are in [docs/releasing.md](docs/releasing.md).

## Architecture

- `app/src/views/` are the pages; `app/src/forms/` the hand-written form
  sections and `registry.ts`, which says which templates have a form.
- `app/src/openehr/` holds FLAT, the web template, mandatory-field validation
  and every Medblocks compensation (`medblocks.ts`).
- `app/src/fhir/` and `app/src/terminology/` are the patient, summary and
  region clients, and the terminology seam.
- `app/server/` is the BFF: `index.ts`, the organisations, the Better dialect
  and the region.
- `app/scripts/` seeds, registers and verifies; `app/tests/` has `unit` and `e2e`.
- `tools/webtemplate-gen/` turns an OPT into a web template (offline, Maven);
  `fixtures/` has the committed web templates and the golden FLAT composition.

Diagrams of the save → FHIR translation → display flow are in
[docs/README.md](docs/README.md).

**The BFF is mandatory.** The stack configures no CORS anywhere, and the
service-account credential must never reach the browser.

**Better is translated in the BFF**, so forms and views only know EHRbase's
format. Better differs in the media type for FLAT, in AQL parameters (pasted in
unquoted), in the spelling of the web template, and in the FLAT keys of
identifiers and of texts with an "other" input. `app/server/cdr-dialect.ts` has
all of it.

**Light DOM is mandatory.** Every component uses
`createRenderRoot() { return this }`, because inside a Lit 3 shadow root
`mb-form`'s slot traversal cannot see its children. Lit then silently drops
`static styles`, so **all CSS lives in `app/src/styles/*.css`**, scoped by tag
name.

**The web template is fetched at runtime** from
`GET /api/templates/:id/webtemplate`, so the app works for any uploaded
template, not only the committed fixture.

## Forms and templates

Uploading an OPT does not make a template fillable. Forms are hand-written,
`app/src/forms/registry.ts` is the one place that knows which templates have
one, and the form refuses to open for any other. The registry, the authoring
rules (Medblocks has ten known defects, nine of them silent) and
mandatory-field checking are in [docs/forms.md](docs/forms.md).

## Data model

Patients live in FHIR, records in openEHR. The link is the EHR's subject
reference, which carries the FHIR Patient's id. Deleting a patient is not
transactional: `DELETE /api/patients/:id` answers `200` with a report, and a
partial failure is a populated `failed[]` in it. The subject reference, the
report, what deletion leaves behind and two HAPI quirks are in
[docs/data-model.md](docs/data-model.md).

## Known limitations

- **No per-user authorisation or audit trail** (see [Security](#security)).
- **Deleting a patient is incomplete.** The empty EHR, the composition history
  and the patient's entry in the stack's index (Idem) stay. See
  [docs/data-model.md](docs/data-model.md#deleting-a-patient).
- **Medblocks doesn't load fields bound to `…|id` or `…|other`.**
  `bindSuffixedFields` in `medblocks.ts` fills them after the import: the UDI
  and distinct identifier of a device, the stage and evidence results of a
  problem.
- **Terminology is a local seed list.** `LocalTerminologyProvider` is a stand-in
  behind a narrow `TerminologyProvider` seam; a Snowstorm or Ontoserver client
  replaces it without touching form code.
- **Medblocks is on Lit 1 with one maintainer.** Accepted with open eyes; the
  custom renderer spiked in the evaluation remains the planned successor.
