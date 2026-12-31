# nictiz-ui

Helm chart for the Nictiz openEHR EMR — the SPA and its BFF, in one pod, plus a
session-mode oauth2-proxy that provides the browser login, plus a registration
Job that installs this app's OIDC clients into the stack's Keycloak realm.

Deploys **alongside** the `health-stack` release from
[`freshehr-open-health-stack`](https://github.com/freshehr/Open-health-stack)
(the "stack repo"): the same k3s cluster on hcloud, the same namespace, a
separate release. The two version and deploy independently. What couples them
is the shared Keycloak realm, and everything nictiz-ui needs in it, this chart
registers itself, so the stack repo stays agnostic of this app.

## Topology

```
                    hcloud load balancer
                             │
                    ingress-nginx (k3s)
                             │
      ┌──────────────────────┴───────────────────────┐
      │                                              │
  health.<domain>                          nictiz-demo.<domain>
  /fhir /openfhir → Bearer (oauth2-proxy)  /  (SPA + /api) → Keycloak login
  /ehrbase → EHRbase validates natively    /oauth2/* (the login flow itself)
  /auth    → Keycloak (public)                       │
      │                                              │
  hapi · ehrbase · openfhir  ◄── in-cluster ──  nictiz-ui (SPA + BFF)
```

Two hostnames, because each serves a different **kind of caller**. The
health-stack host exposes the raw back-end APIs to *machines*: Bearer JWTs from
the realm's service-account clients, validated by the stack's Bearer-only
oauth2-proxy. `nictiz-demo` serves *humans*: a session-mode oauth2-proxy owns
the browser login for this host. Both flows live in one realm (one set of
users, one place to rotate secrets), and each host runs the proxy mode its
callers need.

Neither gate applies to the BFF's own calls, nor to the openFHIR interceptor's:
they go over in-cluster Service DNS, and edge auth covers only what arrives
through the ingress.

> Scripting against either host needs a Bearer token from the realm:
> `make token` in the stack repo, or the `client_credentials` flow with
> `terraform output -raw kc_api_client_secret`.

## Why one pod

The BFF is not optional infrastructure wrapped around the SPA. It holds the
EHRbase service-account credential (which must never reach the browser) and it
is what makes `/api` same-origin, so the SPA needs no CORS configuration at all.
Splitting them into an nginx pod and a node pod would reintroduce the
cross-origin problem the BFF exists to remove, in exchange for nothing.

## Requirements

| | |
|---|---|
| Namespace | The one the `health-stack` release occupies (`health-stack`) |
| Secret | `keycloak-secret` (the stack's Keycloak bootstrap admin) — read by the registration Job |
| Realm | `freshehr`, with its `USER` realm role and the `openfhir.map` client scope — the stack's realm import provides all of these (a pre-native-OAuth stack realm lacks the scope; the Job then warns and skips it) |
| Cluster | ingress-nginx + cert-manager, installed by the stack's Terraform |
| DNS | `ingress.host` resolving to the hcloud load balancer IP |
| Image | `ghcr.io/freshehrteam/nictiz-ui`, pullable anonymously (or with `imagePullSecrets`) |

Same-namespace is not cosmetic: the BFF resolves `ehrbase`, `hapi`, `openfhir`
and `keycloak` by bare Service name, and the Job reads the admin credentials
from a namespace-local Secret.

### One-time setup

**DNS.** Point an A record for `ingress.host` at the load balancer:

```bash
terraform -chdir=<stack>/terraform/envs/hetzner output load_balancer_ipv4
```

**The image package.** A `v*` tag (or a manual run of the `build-image`
workflow) publishes the image with the workflow's own `GITHUB_TOKEN`, no repo
secrets. GHCR creates a new package **private**: after the first push, make
`nictiz-ui` public at github.com/orgs/freshehrteam/packages (Package settings →
Change visibility). Until then the workflow stays green and the pods sit in
`ImagePullBackOff`.

## How registration works

This chart generates its own credentials and registers them, so no realm
content for this app lives in the stack repo:

1. **Secrets** (`templates/secrets.yaml`): the BFF client secret, the
   oauth2-proxy client + cookie secrets, and the demo user's password are
   generated at install and **sticky** across upgrades (re-read from the live
   Secret via `lookup`, only generated when absent).
2. **Registration Job** (`templates/register-job.yaml`, post-install +
   post-upgrade hook): runs `scripts/register-clients.ts` from this app's own
   image against Keycloak's admin API. Idempotent create-or-update of:
   - `nictiz-ui-svc` — `client_credentials` service account for the
     BFF→EHRbase and BFF→openFHIR hops, with the `oauth2-proxy` audience
     mapper, the `tenant: freshehr` claim mapper (the protected openFHIR
     engine keys its data store by that claim), the `openfhir.map` optional
     client scope (the engine's mapping API demands it; the BFF requests it
     via `scope=`), and realm role `USER`;
   - `nictiz-ui` — standard-flow client for the browser login, redirect URI
     derived from `ingress.host` (one source of truth — realm and ingress
     cannot drift);
   - the `demo` human user (optional), realm role `USER`.

Because the Job re-runs on every upgrade and updates in place, it is also the
migration path: Keycloak's `--import-realm` never updates an existing realm,
and this sidesteps that limitation entirely.

**The accepted trade-off:** the Job authenticates with the Keycloak
**bootstrap admin** credentials (from the stack's `keycloak-secret`). That is
the price of keeping app-specific realm content out of the stack repo. The Job
is short-lived and hook-deleted; the admin credentials never reach the serving
pods.

## Install

Installed from this repo, not from a chart registry. CI validates the chart on
every change (`.github/workflows/helm-lint.yml`) but publishes nothing — a
packaged copy in a registry would be a second artifact that nothing installs
from, and that can silently disagree with the working tree.

```bash
helm upgrade --install nictiz-ui . \
  -n health-stack \
  -f values-hetzner.yaml
```

`values-hetzner.yaml` carries the host, the tag and the organisations, so no
`--set` flags are needed. The tag is `image.tag`; cutting a new one is the chain
in [Releasing](../../docs/releasing.md).

> ⚠ Image tags are **unprefixed**: the build workflow strips the `v` from git
> tags, so git tag `v1.2.0` publishes Docker tag `1.2.0`. Passing
> `image.tag=v1.2.0` ends in `ErrImagePull`.

`organisations` in `values-hetzner.yaml` needs a stack release with Idem,
EHRbase 2 and Better. For a stack without them, set it to `[]`: the app then
uses the one CDR and FHIR address under `upstreams`.

## Verify

```bash
kubectl rollout status deploy/nictiz-ui -n health-stack

curl -s -o /dev/null -w '%{http_code}\n' https://nictiz-demo.<domain>/            # 302 → /oauth2/start
TOKEN=$(cd <stack>/docker && make -s token)   # or any api-client client_credentials token
curl -H "Authorization: Bearer $TOKEN" https://nictiz-demo.<domain>/api/health     # 200
```

`/api/health` reports whether the BFF can reach EHRbase and HAPI: the check that
this release and the stack release are actually wired together.

In the browser, log in as `demo`. The password:

```bash
kubectl get secret nictiz-ui-demo-user -n health-stack -o jsonpath='{.data.password}' | base64 -d
```

An empty CDR has no template, so the form has nothing to render. From the stack
repo, `make template` uploads the OPTs (the stack ships the EPS set, which is
what this app has a form for) and `make bootstrap` makes openFHIR re-scan its
mappings. On a CDR that is not fresh, check that a saved composition maps to a
Bundle with more than one entry: openFHIR keys mappers by archetype globally,
so leftover IPS mappers collide with the EPS ones and `tofhir` answers 200 with
an empty Bundle.

## Values worth knowing

| Key | Default | Notes |
|---|---|---|
| `image.tag` | `latest` | Pin an immutable tag in production |
| `organisations` | `[]` | Who the app can work as, each with a FHIR address and a CDR; replaces `upstreams.ehrbaseBase` and `.fhirBase`. Needed on a stack with Idem. Format in `values.yaml` |
| `upstreams.unioBase` | *(empty)* | Unio's in-cluster address. Set, the app shows a patient's compositions at every organisation |
| `ingress.host` | `nictiz-demo.yourdomain.com` | Must resolve to the LB IP; also becomes the OAuth redirect URI |
| `oidc.tokenUrl` | in-cluster Keycloak | Where the BFF fetches its `client_credentials` tokens |
| `oidc.issuerUrl` | *(none — required)* | The realm's PUBLIC issuer on the **stack** host, not this one |
| `keycloak.registration.enabled` | `true` | The self-registration Job |
| `keycloak.registration.adminSecret` | `keycloak-secret` | The stack's bootstrap-admin Secret |
| `keycloak.demoUser.enabled` | `true` | Demo human login; password in `nictiz-ui-demo-user` |
| `auth.required` | `true` | BFF rejects anything not via the proxy |
| `auth.oauth2Proxy.enabled` | `true` | The browser-login gate |
| `auth.oauth2Proxy.cookieRefresh` | `4m` | **Load-bearing** — see below |
| `auth.defaultUserName` | `Demo User` | Local-dev fallback only; deployed, the composer is the logged-in user |
| `networkPolicy.enabled` | `true` | Restricts pod ingress to ingress-nginx |

### `oidc.issuerUrl`

Deliberately has no default. It is the freshehr realm's public issuer on the
health-stack host (e.g. `https://health.example.com/auth/realms/freshehr`) —
the UI's oauth2-proxy fetches OIDC discovery from it and sends the browser
there to log in. A wrong value fails only at login time with an opaque error,
so the chart refuses to render without one (`required`), and CI asserts that
refusal survives refactors.

### `auth.oauth2Proxy.cookieRefresh`

Must stay **below** the realm's `accessTokenLifespan` (300 s). The session
cookie outlives the access token stored inside it; refreshing every 4 minutes
keeps that token fresh. Set it ≥ 5 minutes and `/oauth2/auth` starts failing
once the token expires — nginx then 302s the SPA's background API fetches,
which surfaces as opaque JSON-parse errors in the app, not as a login screen.

## How the auth layers fit

| Layer | Does what | Fails how |
|---|---|---|
| ingress-nginx `auth-url` → oauth2-proxy | Redirects anonymous browsers into the Keycloak login; verifies the session on every request | 302 to the login, before the BFF is reached |
| `auth-response-headers` | Copies the verified `X-Auth-Request-User`/`-Email`/`-Preferred-Username` onto the proxied request | |
| BFF `REQUIRE_AUTH` | Rejects requests carrying no proxy identity | 401: a direct pod hit cannot bypass the gate |
| BFF → EHRbase | `client_credentials` Bearer token as `nictiz-ui-svc` (EHRbase runs `SECURITY_AUTHTYPE=OAUTH`) | 502 with a Keycloak hint when no token can be fetched |
| BFF → openFHIR | Same `nictiz-ui-svc` token with `scope=openfhir.map` + `tenant: freshehr` claim (the engine runs `openfhir.protected` with per-API scopes; `/status` health probe stays permitAll) | Same 502 |
| NetworkPolicy | Only ingress-nginx may connect to the BFF and proxy pods | Lateral in-cluster access is refused |

Layered because the BFF *trusts* the identity its proxy asserts — inherent to
forward-auth. `REQUIRE_AUTH` alone would still believe a forged header from
inside the cluster; the NetworkPolicy is what makes "came through the ingress"
true rather than assumed. k3s enforces NetworkPolicy out of the box.

Two Ingress objects publish the same host: the main one carries the `auth-url`
gate; a second, ungated one exposes only `/oauth2/*` (the login flow cannot
itself require being logged in). The auth annotations are emitted by the
template, not `values.annotations` — an environment values file that overrides
the annotations map must not be able to drop the access control by accident.

Per-user identity is **done**: oauth2-proxy forwards who logged in, `/api/me`
returns them, and every composition's `composer` is the actual person at the
keyboard. Per-user *authorisation* and an audit trail are not: every realm
account has the same full access.

`/healthz` is served outside the guard: kubelet probes hit the pod directly and
are unaffected by edge auth. Externally the path IS edge-gated — an uptime
monitor pointed at `https://<host>/healthz` must either send a Bearer token or
watch the 302 as its "up" signal.
