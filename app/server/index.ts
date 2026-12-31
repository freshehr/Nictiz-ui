/**
 * BFF for the Nictiz openEHR EMR.
 *
 * Mandatory, not a convenience. The stack configures no CORS anywhere, and
 * EHRbase only answers OAuth2 Bearer tokens from the freshehr Keycloak realm —
 * credentials that must never reach the browser. This process is the only
 * thing holding the client secret, and it gives the SPA a stable same-origin
 * base URL for both back ends.
 *
 * It fronts three kinds of server:
 *   openEHR (CDR) — compositions, EHRs, templates, AQL: EHRbase, or Better
 *   HAPI FHIR R4  — Patient demographics, and the mapped Patient Summary Bundles
 *   openFHIR      — FHIR Connect mapping (openEHR composition -> FHIR Bundle)
 *
 * On a federated stack there are several organisations, each with its own CDR
 * and its own patients in HAPI. Every request works for exactly one of them,
 * named by the `X-Organisation` header — see `organisation.ts`.
 *
 * SECURITY: this process performs NO authentication of its own. Every request
 * runs as one shared service account (`nictiz-ui-svc`, client_credentials), so
 * anything that can reach this port can read and write every record.
 *
 * That is safe only because of where it is deployed. In the Hetzner deployment
 * the ingress gates the entire host through oauth2-proxy (Keycloak login), so
 * an unauthenticated request never arrives — and the proxy forwards who the
 * user is as X-Auth-Request-User. Locally there is no gate at all — do not
 * expose this port beyond localhost without one. `requireUpstreamAuth` below
 * turns the assumption into an enforced invariant rather than a comment. See
 * README.
 */

import express from 'express';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

import { callerIdentity, type HeaderBag } from './identity';
import { createTokenManager } from './oidc';
import { identifyBundleWithPatient, linkBundleToComposition } from './bundle-link';
import { adoptedEhrStatus, ehrIdentifiers, interceptorEhr, namesAnotherPatient } from './ehr-link';
import { bundleSummaries } from './bundle-summaries';
import { organisationsFrom, selectOrganisation, type Organisation } from './organisation';
import { REGION_AQL, bsnOf, regionFrom, unioBaseFrom, type Region } from './region';
import {
  BETTER_FLAT,
  aqlParameters,
  flatFromBetter,
  flatToBetter,
  impliedSuffixes,
  normaliseWebTemplate,
  type Flat,
  type ImpliedSuffixes,
} from './cdr-dialect';

const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(here, '../../.env') });

/** Who this EMR can work as; the first is the default. See `organisation.ts`. */
const ORGANISATIONS = organisationsFrom(process.env);

/** Unio, for a patient's compositions elsewhere. Empty without it. See `region.ts`. */
const UNIO_BASE = unioBaseFrom(process.env, ORGANISATIONS);

/**
 * Extra certificate authorities for the CDRs, as a PEM file.
 *
 * Locally, EHRbase 2 and Better are only reachable through the stack's nginx,
 * whose certificate is self-signed. Added to the default ones, never replacing
 * the check. `setDefaultCACertificates` needs Node 22.19 or later.
 */
const CA_FILE =
  process.env.OPENEHR_CA_FILE ||
  ([UNIO_BASE, ...ORGANISATIONS.map((o) => o.cdr.baseUrl)].some((u) => u.startsWith('https://localhost'))
    ? resolve(here, '../../../freshehr-open-health-stack/docker/nginx/certs/tls.crt')
    : '');
if (CA_FILE) {
  if (existsSync(CA_FILE)) {
    tls.setDefaultCACertificates([
      ...tls.getCACertificates('default'),
      readFileSync(CA_FILE, 'utf8'),
    ]);
  } else {
    console.warn(`[bff] certificate not found: ${CA_FILE}. Set OPENEHR_CA_FILE to the stack's`);
    console.warn('[bff] docker/nginx/certs/tls.crt, or CDRs on https://localhost stay unreachable.');
  }
}

const OPENFHIR_BASE = process.env.OPENFHIR_BASE ?? 'http://localhost:8083';
// Hades, the stack's FHIR terminology server (SNOMED CT / LOINC). Like
// FHIR_BASE this includes the /fhir prefix — its whole API lives under it.
const HADES_BASE = process.env.HADES_BASE ?? 'http://localhost:8084/fhir';
// Keycloak client_credentials for the BFF→EHRbase hop. The dev fallbacks are
// the fixed values baked into the compose stack's committed realm import, so a
// bare `npm run dev` against the local stack works with no .env at all.
const OIDC_TOKEN_URL =
  process.env.OIDC_TOKEN_URL ??
  'http://localhost:8081/auth/realms/freshehr/protocol/openid-connect/token';
const OIDC_CLIENT_ID = process.env.OIDC_CLIENT_ID ?? 'nictiz-ui-svc';
const OIDC_CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET ?? 'dev-nictiz-ui-svc-secret';
const PORT = Number(process.env.PORT ?? 3001);
const ORIGIN = process.env.CORS_ORIGIN ?? 'http://localhost:5173';

/**
 * Where the built SPA lives, when this process is also serving it.
 *
 * In the container the SPA and the BFF are one image and one process: the SPA
 * is then same-origin with its own API by construction, which is why no CORS
 * configuration is needed there. In local dev Vite serves the SPA on :5173 and
 * proxies /api here, so this stays unset and the CORS header above does the job.
 */
const STATIC_DIR = process.env.STATIC_DIR ?? '';

/**
 * Where the golden FLAT fixture lives (served by /api/golden).
 *
 * Configurable because the layout differs between the two ways this runs. In
 * the repo `server/` sits at `app/server/`, so `../../fixtures` is the repo
 * root. In the container `server/` is at `/app/server/`, where the same
 * relative path resolves to `/fixtures` — which does not exist, and the
 * endpoint 500s. The default preserves the repo layout; the image sets this.
 */
const FIXTURES_DIR = process.env.FIXTURES_DIR ?? resolve(here, '../../fixtures');

/**
 * Refuse to serve unless an authenticating proxy is definitely in front.
 *
 * Set to "true" in any deployed environment. It converts the deployment's
 * central assumption — "nothing reaches us unauthenticated" — from a comment
 * into a startup check plus a per-request check, so a misconfigured ingress
 * fails closed (503/401) instead of silently publishing the whole CDR.
 */
const REQUIRE_AUTH = /^(1|true|yes)$/i.test(process.env.REQUIRE_AUTH ?? '');

/**
 * Header naming the authenticated user, set by the proxy.
 *
 * oauth2-proxy answers the ingress's auth-url subrequest with
 * `X-Auth-Request-User` / `X-Auth-Request-Email` (OAUTH2_PROXY_SET_XAUTHREQUEST),
 * and the ingress copies them onto the proxied request via
 * auth-response-headers. Most OIDC forward-auth proxies speak the same
 * convention, which is why the names are configurable rather than hardcoded.
 */
const AUTH_USER_HEADER = (process.env.AUTH_USER_HEADER ?? 'x-auth-request-user').toLowerCase();
const AUTH_EMAIL_HEADER = (process.env.AUTH_EMAIL_HEADER ?? 'x-auth-request-email').toLowerCase();

/**
 * Display name for the UNAUTHENTICATED local-dev case only.
 *
 * Deployed, the edge oauth2-proxy always forwards a per-user identity and this
 * value is never consulted. Locally there is no proxy, so /api/me falls back to
 * it. It is deliberately not a plausible human name: a composition in the CDR
 * should not look like it was recorded by a specific clinician when the system
 * cannot actually tell who was at the keyboard.
 */
const DEFAULT_USER_NAME = process.env.DEFAULT_USER_NAME ?? 'Demo User';

/**
 * The namespace under which an EHR's subject points at a FHIR Patient. It is
 * half of the lookup key: `GET /ehr?subject_id=<id>&subject_namespace=fhir`.
 * Changing it orphans every EHR already linked, so it lives in one place.
 */
const FHIR_NAMESPACE = 'fhir';

const tokens = createTokenManager({
  tokenUrl: OIDC_TOKEN_URL,
  clientId: OIDC_CLIENT_ID,
  clientSecret: OIDC_CLIENT_SECRET,
  // One shared token serves both upstreams. EHRbase authorizes on
  // realm_access.roles and ignores the scope claim; the openFHIR engine
  // (openfhir.protected) demands SCOPE_openfhir.map on the $tofhir operation —
  // and it is an OPTIONAL client scope in the realm, present only when
  // requested. Registered onto nictiz-ui-svc by scripts/register-clients.ts.
  scope: 'openfhir.map',
});

/**
 * fetch an upstream as the service account, retrying exactly ONCE on 401.
 *
 * A 401 with a token the cache believed valid means clock drift, a Keycloak
 * restart, or a revoked session — all settled by one fresh token. More retries
 * would only hammer a genuinely broken auth config with the same failure.
 */
async function bearerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const request = (token: string) =>
    fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });

  const upstream = await request(await tokens.getToken());
  if (upstream.status !== 401) return upstream;

  tokens.invalidate();
  return request(await tokens.getToken());
}

const app = express();

/**
 * Never cache API responses.
 *
 * Express sets an `ETag` on every JSON response, so the browser revalidates and
 * happily reuses a cached body — and a SPA that has just created a patient then
 * re-reads a patient list that does not contain them. The same applies to
 * composition lists after a save.
 *
 * Every route here is a live read of clinical data whose whole value is being
 * current, so caching is disabled globally rather than per route.
 */
app.set('etag', false);
app.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/**
 * Liveness/readiness, deliberately BEFORE the auth guard.
 *
 * Kubernetes probes are not authenticated callers. If this sat behind
 * `requireUpstreamAuth` every probe would 401, the Deployment would never go
 * ready, and the rollout would fail with a symptom that looks nothing like its
 * cause. It reports only that the process is up — no stack state, nothing worth
 * gating.
 */
app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

/** Binds this process's header configuration to the shared resolver. */
function identityOf(req: express.Request): string | null {
  return callerIdentity(req.headers as HeaderBag, {
    user: AUTH_USER_HEADER,
    email: AUTH_EMAIL_HEADER,
  });
}

/**
 * Enforces that an authenticating proxy is in front of us.
 *
 * When REQUIRE_AUTH is on, a request must arrive carrying the proxy's identity
 * header. A request without it did not come through the ingress — it reached
 * this port directly (a misrouted Service, a port-forward, a NetworkPolicy gap)
 * — and serving it would mean answering an unauthenticated caller with the full
 * contents of the CDR.
 *
 * The fail-closed direction matters: the wrong behaviour here is to serve, not
 * to refuse, so an ingress that stops forwarding the header breaks the app
 * loudly instead of quietly removing the only access control there is.
 */
function requireUpstreamAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (!REQUIRE_AUTH) return next();

  if (!identityOf(req)) {
    res.status(401).json({
      error: 'Unauthenticated',
      detail:
        'No proxy identity present. This service must be reached through the ' +
        'authenticating ingress, not directly.',
    });
    return;
  }
  next();
}

app.use(express.json({ limit: '10mb' }));
// OPT uploads are XML, not JSON — parsed as raw text and forwarded verbatim.
app.use(express.text({ type: ['application/xml', 'text/xml'], limit: '10mb' }));

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', ORIGIN);
  res.header('Access-Control-Allow-Headers', 'Content-Type, X-Organisation');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/**
 * Mounted AFTER the CORS middleware on purpose.
 *
 * A CORS preflight is an unauthenticated OPTIONS request by specification — the
 * browser sends no custom headers on it, so it can never satisfy the guard.
 * Ahead of CORS it would 401 every preflight and break the dev setup entirely;
 * behind it, the preflight is answered 204 and the real request that follows is
 * the one that gets checked.
 */
app.use(requireUpstreamAuth);

/**
 * Resolves which organisation a request works for.
 *
 * An unknown id is refused, never answered for the default organisation: a tab
 * left open on an organisation that no longer exists must not start showing,
 * or storing, another one's data.
 */
app.use('/api', (req, res, next) => {
  const requested = req.get('x-organisation');
  const organisation = selectOrganisation(ORGANISATIONS, requested);
  if (!organisation) {
    res.status(400).json({
      error: 'Unknown organisation',
      detail: `${requested} is not one of: ${ORGANISATIONS.map((o) => o.id).join(', ')}`,
    });
    return;
  }
  res.locals.organisation = organisation;
  next();
});

const orgOf = (res: express.Response): Organisation => res.locals.organisation;

function upstreamUrl(base: string, path: string, query: Record<string, string>): string {
  const url = new URL(`${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * Single place where openEHR URLs are built. Template ids contain spaces
 * (`EPS Patient Summary`), so encoding lives here and nowhere else.
 */
function openehrUrl(org: Organisation, path: string, query: Record<string, string> = {}): string {
  return upstreamUrl(org.cdr.baseUrl, path, query);
}

function fhirUrl(org: Organisation, path: string, query: Record<string, string> = {}): string {
  return upstreamUrl(org.fhirBase, path, query);
}

/**
 * An error with its cause: `fetch` reports every network problem as "fetch
 * failed", and keeps "self-signed certificate" or "connection refused" inside.
 */
function reasonOf(err: unknown): string {
  const { message, cause } = err as Error & { cause?: { code?: string; message?: string } };
  const why = cause?.code ?? cause?.message;
  return why ? `${message} (${why})` : message;
}

/** The 502 for a CDR that cannot be reached, naming which one it is. */
function openehrUnreachable(res: express.Response, err: unknown): void {
  const { name, cdr } = orgOf(res);
  // Stack down is the common case — say so plainly instead of a bare 500.
  // A token-fetch failure surfaces here too, hence the second half of the hint.
  res.status(502).json({
    error: err instanceof TypeError ? `Cannot reach ${cdr.name}` : `Request to ${cdr.name} failed`,
    detail: reasonOf(err),
    hint:
      `Is the stack up? Expected the openEHR server of ${name} at ${cdr.baseUrl} — ` +
      `or is Keycloak unreachable at ${OIDC_TOKEN_URL}?`,
  });
}

async function forward(
  res: express.Response,
  url: string,
  init: RequestInit = {},
): Promise<void> {
  try {
    const upstream = await bearerFetch(url, init);

    const body = await upstream.text();
    res.status(upstream.status);
    res.type(upstream.headers.get('content-type') ?? 'application/json');
    res.send(body);
  } catch (err) {
    openehrUnreachable(res, err);
  }
}

/**
 * FHIR is unauthenticated in this stack, so it gets its own forwarder.
 *
 * `Cache-Control: no-cache` because HAPI reuses cached search results for
 * identical queries (default window ~60s): without it, a patient list fetched
 * right after a create is answered from the cache and omits the new patient.
 * Harmless on reads and writes, so it is set for every forwarded request.
 */
async function forwardFhir(
  res: express.Response,
  url: string,
  init: RequestInit = {},
): Promise<void> {
  try {
    const upstream = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/fhir+json',
        'Cache-Control': 'no-cache',
        ...(init.headers ?? {}),
      },
    });
    const body = await upstream.text();
    res.status(upstream.status);
    res.type(upstream.headers.get('content-type') ?? 'application/fhir+json');
    res.send(body);
  } catch (err) {
    res.status(502).json({
      error: 'Cannot reach the FHIR server',
      detail: (err as Error).message,
      hint: `Is the stack up? Expected HAPI FHIR at ${orgOf(res).fhirBase}`,
    });
  }
}

/**
 * openFHIR forwarder.
 *
 * Separate from `forward()` because **openFHIR answers errors in plain
 * text**, not JSON: the engine does
 * `ResponseEntity.badRequest().body(e.getMessage())`, so a mapping failure
 * arrives as a bare sentence. Passing that through verbatim would make the
 * browser's `json()` helper die on a parse error and report a syntax error
 * instead of the engine's actual complaint, which is the one thing worth
 * knowing. Non-2xx bodies are therefore wrapped as `{ error: <text> }`.
 *
 * Authenticated like the EHRbase hop: the engine runs as an OAuth2 resource
 * server (openfhir.protected in the stack), and the $tofhir operation demands
 * scope `openfhir.map` — which the shared token manager requests. The token's
 * `tenant: freshehr` claim (hardcoded mapper on nictiz-ui-svc) selects the
 * engine-side data store; without it the engine silos this client under its
 * own `sub` and finds no contexts/mappings.
 */
async function forwardOpenFhir(
  res: express.Response,
  url: string,
  init: RequestInit = {},
): Promise<void> {
  try {
    const upstream = await bearerFetch(url, init);

    const body = await upstream.text();
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: body.trim() || `openFHIR returned HTTP ${upstream.status}`,
      });
    }
    res.status(upstream.status);
    res.type(upstream.headers.get('content-type') ?? 'application/json');
    res.send(body);
  } catch (err) {
    res.status(502).json({
      error: 'Cannot reach openFHIR',
      detail: (err as Error).message,
      hint: `Is the stack up? Expected openFHIR at ${OPENFHIR_BASE}`,
    });
  }
}

// --- openEHR helpers --------------------------------------------------------

async function openehr(
  org: Organisation,
  path: string,
  query: Record<string, string> = {},
  init: RequestInit = {},
) {
  return bearerFetch(openehrUrl(org, path, query), init);
}

/** Throws when the CDR doesn't answer properly: "no templates" is another answer. */
async function listTemplateIds(org: Organisation, signal?: AbortSignal): Promise<string[]> {
  const upstream = await openehr(org, 'definition/template/adl1.4', {}, { signal });
  if (!upstream.ok) throw new Error(`${org.cdr.name} answered HTTP ${upstream.status}`);
  const templates = await upstream.json();
  return Array.isArray(templates)
    ? templates.map((t: any) => t.template_id ?? t.templateId).filter(Boolean)
    : [];
}

/**
 * Runs an AQL query with bound parameters.
 *
 * Parameterised rather than interpolated: an ehrId reaching AQL as a raw string
 * is an injection seam. `aqlParameters` covers the server that interpolates
 * parameters itself.
 */
async function aql(
  org: Organisation,
  q: string,
  parameters: Record<string, string> = {},
): Promise<{ rows: unknown[][] }> {
  const upstream = await openehr(org, 'query/aql', {}, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      Object.keys(parameters).length
        ? { q, query_parameters: aqlParameters(org.cdr.dialect, parameters) }
        : { q },
    ),
  });
  if (!upstream.ok) {
    throw new Error(`AQL failed (HTTP ${upstream.status}): ${(await upstream.text()).slice(0, 500)}`);
  }
  return upstream.json() as Promise<{ rows: unknown[][] }>;
}

/** One AQL count, or 0 when the query fails — used only for dashboard tiles. */
async function countOf(org: Organisation, q: string): Promise<number> {
  try {
    const result = await aql(org, q);
    return Number(result.rows?.[0]?.[0] ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Per organisation and template. Emptied when a template is uploaded here, and
 * short-lived because one can also be uploaded past this process.
 */
const suffixCache = new Map<string, { until: number; loading: Promise<ImpliedSuffixes> }>();
const SUFFIX_CACHE_MS = 60_000;

/**
 * How Better's FLAT keys for a template differ from EHRbase's.
 *
 * A failure is thrown, not worked around: without this a stored composition
 * would open with fields missing, and the next save would remove them.
 */
function betterSuffixes(org: Organisation, templateId: string): Promise<ImpliedSuffixes> {
  const key = `${org.id}\n${templateId}`;
  const cached = suffixCache.get(key);
  if (cached && cached.until > Date.now()) return cached.loading;

  const loading = (async () => {
    const upstream = await openehr(
      org,
      `definition/template/adl1.4/${encodeURIComponent(templateId)}`,
      {},
      { headers: { Accept: 'application/openehr.wt+json' } },
    );
    if (!upstream.ok) {
      throw new Error(`Web template of ${templateId}: ${org.cdr.name} answered HTTP ${upstream.status}`);
    }
    return impliedSuffixes(normaliseWebTemplate(await upstream.json()));
  })();
  suffixCache.set(key, { until: Date.now() + SUFFIX_CACHE_MS, loading });
  loading.catch(() => suffixCache.delete(key));
  return loading;
}

/** Answers with Better's response, its FLAT body translated to EHRbase's keys. */
async function sendBetterFlat(
  res: express.Response,
  upstream: Response,
  suffixes: ImpliedSuffixes,
): Promise<void> {
  const body = await upstream.text();
  res.status(upstream.status);
  if (!upstream.ok || !body) {
    res.type('application/json').send(body);
    return;
  }
  res.json(flatFromBetter(JSON.parse(body) as Flat, suffixes));
}

/** Creates or updates a composition from a FLAT body, in the CDR's own dialect. */
async function writeFlat(
  res: express.Response,
  path: string,
  templateId: string,
  init: { method: 'POST' | 'PUT'; headers?: Record<string, string>; flat: Flat },
): Promise<void> {
  const org = orgOf(res);

  if (org.cdr.dialect !== 'better') {
    return forward(res, openehrUrl(org, path, { format: 'FLAT', templateId }), {
      method: init.method,
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
        ...init.headers,
      },
      body: JSON.stringify(init.flat),
    });
  }

  try {
    const suffixes = await betterSuffixes(org, templateId);
    const upstream = await openehr(org, path, {}, {
      method: init.method,
      headers: {
        'Content-Type': BETTER_FLAT,
        Accept: BETTER_FLAT,
        Prefer: 'return=representation',
        ...init.headers,
      },
      body: JSON.stringify(flatToBetter(init.flat, suffixes, templateId)),
    });
    await sendBetterFlat(res, upstream, suffixes);
  } catch (err) {
    openehrUnreachable(res, err);
  }
}

/** Reads a composition as FLAT, in the CDR's own dialect. */
async function readFlat(res: express.Response, path: string): Promise<void> {
  const org = orgOf(res);
  if (org.cdr.dialect !== 'better') {
    return forward(res, openehrUrl(org, path, { format: 'FLAT' }));
  }

  try {
    // Better's FLAT body doesn't say which template it is of, and the keys can't
    // be translated without it. The canonical form does.
    const [upstream, canonical] = await Promise.all([
      openehr(org, path, {}, { headers: { Accept: BETTER_FLAT } }),
      openehr(org, path),
    ]);
    if (!upstream.ok) return await sendBetterFlat(res, upstream, new Map());

    const templateId = canonical.ok
      ? (await canonical.json())?.archetype_details?.template_id?.value
      : undefined;
    if (!templateId) throw new Error('The composition names no template');
    await sendBetterFlat(res, upstream, await betterSuffixes(org, templateId));
  } catch (err) {
    openehrUnreachable(res, err);
  }
}

// --- identity ---------------------------------------------------------------

/**
 * Who the proxy says is calling. The SPA reads this once at startup and uses it
 * for `composer` on every composition.
 *
 * oauth2-proxy forwards a real per-user identity, so the name IS the person at
 * the keyboard: preferred_username when the proxy sends it (it does, with
 * SET_XAUTHREQUEST), else the identity header itself. `DEFAULT_USER_NAME` is
 * only the unauthenticated local-dev fallback, where there is no proxy at all.
 */
app.get('/api/me', (req, res) => {
  const id = identityOf(req) ?? '';
  const rawPreferred = req.headers['x-auth-request-preferred-username'];
  const preferred = (Array.isArray(rawPreferred) ? rawPreferred[0] : rawPreferred)?.trim();

  res.json({
    id: id || 'anonymous',
    name: (id && (preferred || id)) || DEFAULT_USER_NAME,
    authenticated: Boolean(id),
  });
});

/**
 * The organisations the switcher offers. No addresses: the browser never talks
 * to these servers.
 */
app.get('/api/organisations', (_req, res) =>
  res.json({
    default: ORGANISATIONS[0].id,
    organisations: ORGANISATIONS.map(({ id, name, community, cdr }) => ({
      id,
      name,
      community,
      cdr: cdr.name,
    })),
    /** Whether a patient's compositions at other organisations can be looked up. */
    region: Boolean(UNIO_BASE),
  }),
);

// --- health & stats ---------------------------------------------------------

/** Long enough for a busy CDR, short enough that one that hangs doesn't block the page. */
const HEALTH_TIMEOUT_MS = 5000;

/** Reachability of every back end plus the template list. */
app.get('/api/health', async (_req, res) => {
  const org = orgOf(res);
  const health: Record<string, unknown> = {};

  const cdrs = await Promise.all(
    ORGANISATIONS.map(async (o) => {
      try {
        const templates = await listTemplateIds(o, AbortSignal.timeout(HEALTH_TIMEOUT_MS));
        return { id: o.id, openehr: 'up', templates, detail: undefined };
      } catch (err) {
        return { id: o.id, openehr: 'down', templates: [], detail: reasonOf(err) };
      }
    }),
  );
  const own = cdrs.find((c) => c.id === org.id)!;
  health.openehr = own.openehr;
  health.templates = own.templates;
  if (own.detail) health.openehrDetail = own.detail;
  health.organisations = cdrs.map(({ id, openehr }) => ({ id, openehr }));

  // A count of patients rather than /metadata, which HAPI also answers for a
  // tenant that doesn't exist.
  try {
    const upstream = await fetch(fhirUrl(org, 'Patient', { _summary: 'count' }), {
      headers: { Accept: 'application/fhir+json' },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    health.fhir = upstream.ok ? 'up' : `error ${upstream.status}`;
  } catch (err) {
    health.fhir = 'down';
    health.fhirDetail = (err as Error).message;
  }

  // openFHIR has no actuator; `/status` is the engine's own liveness route and
  // the only one that answers without a payload. Its body is NOT forwarded:
  // alongside the version it dumps the engine's whole environment, including
  // OPENFHIR_DB_PASS, so only `engineVersion` is lifted out of it.
  try {
    const upstream = await fetch(`${OPENFHIR_BASE.replace(/\/$/, '')}/status`, {
      headers: { Accept: 'application/json' },
    });
    health.openfhir = upstream.ok ? 'up' : `error ${upstream.status}`;
    if (upstream.ok) {
      const body = (await upstream.json()) as { engineVersion?: string };
      if (body?.engineVersion) health.openfhirVersion = body.engineVersion;
    }
  } catch (err) {
    health.openfhir = 'down';
    health.openfhirDetail = (err as Error).message;
  }

  // Hades has no dedicated health endpoint; /fhir/metadata (the
  // CapabilityStatement) is what its own container healthcheck probes, so the
  // UI reports the same signal. `software.version` names the underlying
  // Hermes release, mirroring what openfhirVersion does for the engine.
  try {
    const upstream = await fetch(`${HADES_BASE.replace(/\/$/, '')}/metadata`, {
      headers: { Accept: 'application/fhir+json' },
    });
    health.hades = upstream.ok ? 'up' : `error ${upstream.status}`;
    if (upstream.ok) {
      const body = (await upstream.json()) as { software?: { version?: string } };
      if (body?.software?.version) health.hadesVersion = body.software.version;
    }
  } catch (err) {
    health.hades = 'down';
    health.hadesDetail = (err as Error).message;
  }

  health.openehrBase = org.cdr.baseUrl;
  health.fhirBase = org.fhirBase;
  health.openfhirBase = OPENFHIR_BASE;
  health.hadesBase = HADES_BASE;
  res.json(health);
});

/** Counts for the Dashboard and Settings tiles. */
app.get('/api/stats', async (_req, res) => {
  const org = orgOf(res);
  const templates = await listTemplateIds(org).catch(() => [] as string[]);

  const [ehrs, compositions] = await Promise.all([
    countOf(org, 'SELECT COUNT(e/ehr_id/value) FROM EHR e'),
    countOf(org, 'SELECT COUNT(c/uid/value) FROM EHR e CONTAINS COMPOSITION c'),
  ]);

  let patients = 0;
  try {
    const upstream = await fetch(fhirUrl(org, 'Patient', { _summary: 'count' }), {
      // no-cache: HAPI caches _summary=count, so the tile lags creates/deletes.
      headers: { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache' },
    });
    if (upstream.ok) patients = Number((await upstream.json())?.total ?? 0);
  } catch {
    // FHIR down — reported by /api/health; a zero tile is honest enough here.
  }

  res.json({ templates: templates.length, templateIds: templates, ehrs, compositions, patients });
});

// --- templates --------------------------------------------------------------

app.get('/api/templates', async (_req, res) => {
  try {
    res.json({ templates: await listTemplateIds(orgOf(res)) });
  } catch (err) {
    res.status(502).json({ error: 'Could not list templates', detail: reasonOf(err) });
  }
});

/**
 * The web template for one template id.
 *
 * `Accept: application/openehr.wt+json` is what turns EHRbase's OPT route into
 * the web-template projection `mb-form` consumes. This is the RUNTIME source
 * (plan "Web template source"): it works for any uploaded template, where the
 * committed fixture only covers the one. It returns 9 top-level children to the
 * fixture's 15 — the 6 extra are pure RM housekeeping and no clinical field
 * differs.
 */
app.get('/api/templates/:id/webtemplate', async (req, res) => {
  const org = orgOf(res);
  const url = openehrUrl(org, `definition/template/adl1.4/${encodeURIComponent(req.params.id)}`);
  const init = { headers: { Accept: 'application/openehr.wt+json' } };
  if (org.cdr.dialect !== 'better') return forward(res, url, init);

  try {
    const upstream = await bearerFetch(url, init);
    if (!upstream.ok) {
      return res.status(upstream.status).type('application/json').send(await upstream.text());
    }
    res.json(normaliseWebTemplate(await upstream.json()));
  } catch (err) {
    openehrUnreachable(res, err);
  }
});

/**
 * Uploads an OPT. The body is XML, kept verbatim — see express.text() above.
 *
 * `Accept` MUST be XML here. The ADL 1.4 upload endpoint only produces XML, so
 * asking for JSON — as `forward` does by default — makes EHRbase reject the
 * request with 406 Not Acceptable before it ever looks at the body. Success and
 * error bodies alike come back as XML.
 */
app.post('/api/templates', (req, res) => {
  res.on('finish', () => suffixCache.clear());
  return forward(res, openehrUrl(orgOf(res), 'definition/template/adl1.4'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml', Accept: 'application/xml' },
    body: typeof req.body === 'string' ? req.body : String(req.body ?? ''),
  });
});

// --- patients (FHIR) --------------------------------------------------------

/**
 * Patient search. `name` maps onto HAPI's `name` search parameter; with no
 * query it lists the first page. Both are verified supported on this server.
 */
app.get('/api/patients', (req, res) => {
  const query: Record<string, string> = { _count: String(req.query._count ?? 50) };
  if (req.query.name) query.name = String(req.query.name);
  if (req.query.identifier) query.identifier = String(req.query.identifier);
  if (req.query.birthdate) query.birthdate = String(req.query.birthdate);
  return forwardFhir(res, fhirUrl(orgOf(res), 'Patient', query));
});

app.get('/api/patients/:id', (req, res) =>
  forwardFhir(res, fhirUrl(orgOf(res), `Patient/${encodeURIComponent(req.params.id)}`)),
);

/** Reads a Patient, or says why not. `patient` is null unless it is there. */
async function readPatient(
  org: Organisation,
  patientId: string,
): Promise<{ status: number; patient: unknown; detail?: string }> {
  const upstream = await fetch(fhirUrl(org, `Patient/${encodeURIComponent(patientId)}`), {
    headers: { Accept: 'application/fhir+json' },
  });
  if (upstream.ok) return { status: 200, patient: await upstream.json() };
  return {
    // 410 is a deleted patient: gone, like one that never was.
    status: upstream.status === 410 ? 404 : upstream.status,
    patient: null,
    detail: (await upstream.text()).slice(0, 500),
  };
}

/**
 * A patient's EHR in the organisation's CDR. Shared by the read route below and
 * by patient deletion, so the two can never disagree about which EHR belongs to
 * whom.
 *
 * The subject reference in the CDR comes first. Older versions of this app gave
 * a Patient an EHR of its own next to the one HAPI made; the subject names the
 * one that was written to, the id on the Patient the other, empty one.
 *
 * The id HAPI put on the Patient is the fallback, for a second Patient with the
 * same BSN: they share an EHR, and its subject can name only the first.
 *
 * No EHR is a legitimate answer, not a failure, and is reported as
 * `{status: 404, ehrId: null}`. Anything else upstream is passed back with its
 * status so each caller can decide whether it is fatal.
 */
async function ehrIdForPatient(
  org: Organisation,
  patientId: string,
  patient: unknown,
): Promise<{ status: number; ehrId: string | null; detail?: string }> {
  const upstream = await openehr(org, 'ehr', {
    subject_id: patientId,
    subject_namespace: FHIR_NAMESPACE,
  });

  if (!upstream.ok && upstream.status !== 404) {
    return { status: upstream.status, ehrId: null, detail: (await upstream.text()).slice(0, 500) };
  }

  const bySubject = upstream.ok ? (await upstream.json())?.ehr_id?.value : null;
  const ehrId = bySubject ?? interceptorEhr(patient, org.cdr.id)?.ehrId ?? null;
  return { status: ehrId ? 200 : 404, ehrId };
}

/**
 * The EHR belonging to a FHIR patient.
 *
 * Two different 404s, told apart by `code`: a patient without an EHR yet, for
 * whom the SPA offers to create one, and a patient this organisation doesn't
 * have, for whom it must not.
 */
app.get('/api/patients/:id/ehr', async (req, res) => {
  const org = orgOf(res);
  const patientId = req.params.id;
  try {
    // HAPI being down leaves the lookup in the CDR, which needs only the id.
    const read = await readPatient(org, patientId).catch((err) => ({
      status: 502,
      patient: null,
      detail: reasonOf(err),
    }));
    if (read.status === 404) {
      return res.status(404).json({
        error: `${org.name} has no such patient`,
        code: 'no-patient',
        patientId,
      });
    }

    const found = await ehrIdForPatient(org, patientId, read.patient);
    if (found.status === 404 && read.status !== 200) {
      // The EHR id may be on the Patient that couldn't be read. "No EHR" would
      // have the SPA offer to create a second one.
      return res.status(502).json({ error: 'FHIR server unreachable', detail: read.detail });
    }
    if (found.status === 404) {
      return res.status(404).json({ error: 'No EHR for this patient', code: 'no-ehr', patientId });
    }
    if (found.status !== 200) {
      return res.status(found.status).json({ error: 'EHR lookup failed', detail: found.detail });
    }

    res.json({ ehrId: found.ehrId });
  } catch (err) {
    openehrUnreachable(res, err);
  }
});

// --- the region -------------------------------------------------------------

/** Longer than the 15 s after which Unio itself stops waiting for the CDRs. */
const UNIO_TIMEOUT_MS = 20_000;

/** Unio said no, or nothing. Its message is meant for the user. */
class RegionError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

function sendRegionError(res: express.Response, err: unknown): void {
  if (err instanceof RegionError) {
    res.status(err.status).json({ error: err.message, detail: err.detail });
    return;
  }
  res.status(502).json({ error: 'Could not reach Unio', detail: reasonOf(err) });
}

/** What every organisation has of a patient, or null when they have no BSN to ask with. */
async function regionOf(org: Organisation, patientId: string): Promise<Region | null> {
  if (!UNIO_BASE) throw new RegionError(404, 'This stack has no Unio');

  const read = await readPatient(org, patientId);
  if (read.status === 404) throw new RegionError(404, `${org.name} has no such patient`);
  if (read.status !== 200) throw new RegionError(502, 'Patient lookup failed', read.detail);

  const bsn = bsnOf(read.patient);
  if (!bsn) return null;

  const upstream = await bearerFetch(`${UNIO_BASE}/query/aql`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // One silent CDR shouldn't hide what the others have; the answer names it.
      'openEHR-federation-completeness': 'partial',
    },
    body: JSON.stringify({ q: REGION_AQL, query_parameters: { bsn } }),
    signal: AbortSignal.timeout(UNIO_TIMEOUT_MS),
  });
  if (!upstream.ok) {
    const body = await upstream.text();
    throw new RegionError(502, `Unio answered HTTP ${upstream.status}`, body.slice(0, 500));
  }
  return regionFrom(await upstream.json(), ORGANISATIONS);
}

/** A patient's compositions at every organisation. */
app.get('/api/patients/:id/region', async (req, res) => {
  try {
    const region = await regionOf(orgOf(res), req.params.id);
    res.json(region ?? { sources: [], compositions: [], noBsn: true });
  } catch (err) {
    sendRegionError(res, err);
  }
});

/**
 * One of those compositions, in canonical JSON, read through Unio.
 *
 * Looked up in the patient's own list first. The address in the browser holds
 * nothing but ids, and one that isn't this patient's must not be shown as theirs.
 */
app.get('/api/patients/:id/region/:uid', async (req, res) => {
  try {
    const region = await regionOf(orgOf(res), req.params.id);
    const found = region?.compositions.find((c) => c.uid === req.params.uid);
    if (!found) {
      throw new RegionError(
        404,
        'This patient has no such composition in the region',
        'It may have been changed or deleted since, or its organisation is not answering.',
      );
    }

    const upstream = await bearerFetch(
      `${UNIO_BASE}/ehr/${encodeURIComponent(found.ehrId)}/composition/${encodeURIComponent(found.uid)}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(UNIO_TIMEOUT_MS) },
    );
    if (!upstream.ok) {
      const body = await upstream.text();
      throw new RegionError(502, `Unio answered HTTP ${upstream.status}`, body.slice(0, 500));
    }
    res.json({ ...found, composition: await upstream.json() });
  } catch (err) {
    sendRegionError(res, err);
  }
});

/**
 * EHRbase 2.28 rejects an empty `{}` body with
 * `JSON parse error: Missing [_type] value` — it requires a fully typed
 * EHR_STATUS. Verified against the running CDR.
 *
 * `external_ref` is what makes `GET /ehr?subject_id=…&subject_namespace=fhir`
 * resolve. Without it the EHR is an orphan: still valid, but unreachable from
 * any patient — which is exactly the state of the 41 EHRs this stack inherited
 * from the PoC.
 */
function ehrStatusFor(fhirPatientId?: string) {
  const status: Record<string, unknown> = {
    _type: 'EHR_STATUS',
    archetype_node_id: 'openEHR-EHR-EHR_STATUS.generic.v1',
    name: { _type: 'DV_TEXT', value: 'EHR Status' },
    subject: { _type: 'PARTY_SELF' },
    is_queryable: true,
    is_modifiable: true,
  };

  if (fhirPatientId) {
    status.subject = {
      _type: 'PARTY_SELF',
      external_ref: {
        _type: 'PARTY_REF',
        namespace: FHIR_NAMESPACE,
        type: 'PERSON',
        id: { _type: 'GENERIC_ID', value: fhirPatientId, scheme: 'FHIR' },
      },
    };
  }

  return status;
}

/**
 * Rewrites an existing EHR's EHR_STATUS so `GET /ehr?subject_id=…` resolves it.
 *
 * This is the HTTP half of adopting the interceptor-provisioned EHR (see
 * ehr-link.ts): read the current status, replace its subject with the
 * external_ref one, PUT it back under optimistic locking. Failure is returned
 * as data rather than thrown so the route can name the patient AND the EHR the
 * caller must reconcile by hand.
 *
 * An EHR that already names another Patient is left as it is, and that counts
 * as linked: see `namesAnotherPatient`.
 */
async function linkEhrToPatient(
  org: Organisation,
  ehrId: string,
  patientId: string,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const current = await openehr(org, `ehr/${encodeURIComponent(ehrId)}/ehr_status`);
  if (!current.ok) {
    return {
      ok: false,
      detail: `EHR_STATUS read failed (HTTP ${current.status}): ${(await current.text()).slice(0, 500)}`,
    };
  }

  const status = await current.json();
  if (namesAnotherPatient(status, patientId, FHIR_NAMESPACE)) return { ok: true };

  const adopted = adoptedEhrStatus(status, ehrStatusFor(patientId).subject as Record<string, unknown>);
  if (!adopted) {
    return { ok: false, detail: 'EHR_STATUS carries no uid — cannot PUT under optimistic locking' };
  }

  const put = await openehr(org, `ehr/${encodeURIComponent(ehrId)}/ehr_status`, {}, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'If-Match': adopted.versionUid },
    body: JSON.stringify(adopted.body),
  });
  if (!put.ok) {
    return {
      ok: false,
      detail: `EHR_STATUS update failed (HTTP ${put.status}): ${(await put.text()).slice(0, 500)}`,
    };
  }

  return { ok: true };
}

/**
 * Creates a FHIR Patient and links exactly ONE EHR to it.
 *
 * The stack's HAPI PatientInterceptor already provisions an EHR for every
 * Patient it stores (precommit hook) and records the id as a Patient
 * identifier. Creating our own EHR on top of that made TWO per patient, with
 * UI-written and openFHIR-written compositions landing in different records —
 * measured live before this handler adopted the interceptor's EHR instead.
 * Adoption means stamping the external_ref onto its EHR_STATUS so the
 * subject_id lookup, the first thing `ehrIdForPatient` tries, resolves it.
 *
 * A stack WITHOUT the interceptor leaves no identifier, and the old behaviour
 * — provision the EHR here — remains as the fallback.
 *
 * If linking or creation fails the patient is left behind — reported rather
 * than rolled back, because a patient with no linked EHR is recoverable while
 * a silent partial success is not.
 */
app.post('/api/patients', async (req, res) => {
  const org = orgOf(res);
  try {
    const created = await fetch(fhirUrl(org, 'Patient'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/fhir+json', Accept: 'application/fhir+json' },
      body: JSON.stringify(req.body),
    });

    if (!created.ok) {
      return res.status(created.status).json({
        error: 'Patient creation failed',
        detail: (await created.text()).slice(0, 1000),
      });
    }

    const patient = await created.json();
    const patientId = patient?.id;
    if (!patientId) {
      return res.status(502).json({ error: 'FHIR returned a patient with no id', patient });
    }

    // The interceptor mutates the Patient before its transaction commits, so
    // the identifier is normally in the POST response already; one re-read
    // covers a HAPI that answers with the pre-hook version of the resource.
    let stored: unknown = patient;
    if (!interceptorEhr(stored, org.cdr.id)) {
      const reread = await readPatient(org, patientId);
      if (reread.patient) stored = reread.patient;
    }
    const ehrId = interceptorEhr(stored, org.cdr.id)?.ehrId;

    // HAPI created the EHR somewhere else: this organisation's FHIR base and CDR
    // don't belong together. Creating another EHR would hide that, and split the
    // patient's record over two CDRs.
    const elsewhere = ehrIdentifiers(stored).map((e) => e.cdrId ?? 'local');
    if (!ehrId && elsewhere.length) {
      return res.status(502).json({
        error: 'Patient created, but its EHR is in another CDR',
        patientId,
        detail:
          `Expected ${org.cdr.id} for ${org.name}, but HAPI used ${elsewhere.join(', ')}. ` +
          'Check which FHIR base and CDR this organisation is configured with.',
      });
    }

    if (ehrId) {
      const linked = await linkEhrToPatient(org, ehrId, patientId);
      if (!linked.ok) {
        return res.status(502).json({
          error: 'Patient created but linking its EHR failed',
          patientId,
          ehrId,
          detail: linked.detail,
        });
      }
      return res.status(201).json({ patientId, ehrId, patient });
    }

    const ehrRes = await openehr(org, 'ehr', {}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(ehrStatusFor(patientId)),
    });

    if (!ehrRes.ok) {
      return res.status(502).json({
        error: 'Patient created but EHR creation failed',
        patientId,
        detail: (await ehrRes.text()).slice(0, 1000),
      });
    }

    const ehr = await ehrRes.json();
    res.status(201).json({ patientId, ehrId: ehr?.ehr_id?.value ?? null, patient });
  } catch (err) {
    res.status(502).json({ error: 'Patient creation failed', detail: reasonOf(err) });
  }
});

/**
 * The uids of every live composition in an EHR.
 *
 * AQL never returns already-deleted compositions, so this is naturally
 * idempotent: run it after a delete and it simply comes back empty. That is
 * what makes calling the delete route twice safe rather than an error path.
 */
async function compositionUidsFor(org: Organisation, ehrId: string | null): Promise<string[]> {
  if (!ehrId) return [];
  const result = await aql(
    org,
    'SELECT c/uid/value FROM EHR e[ehr_id/value=$ehrId] CONTAINS COMPOSITION c',
    { ehrId },
  );
  return (result.rows ?? []).map(([uid]) => String(uid ?? '')).filter(Boolean);
}

/**
 * How many stored Bundles name this patient.
 *
 * `_summary=count` rather than reading the entries: the answer is a number and
 * the Bundles are large. Searching on the bare value, with no `system|` prefix,
 * is what HAPI supports here and was verified against this server.
 *
 * `Cache-Control: no-cache` is NOT optional, and the reason is easy to miss.
 * HAPI caches search results, and the cached count SURVIVES a delete: straight
 * after a successful conditional delete this query still answered `total: 1`
 * while the same search without `_summary` correctly answered 0 and the
 * resource itself read 410 Gone. Measured live on this server. Without the
 * header the delete under-reports what it removed, and the deletion preview
 * offers to remove Bundles that are already gone.
 */
async function countBundlesFor(org: Organisation, patientId: string): Promise<number> {
  const upstream = await fetch(
    fhirUrl(org, 'Bundle', { identifier: patientId, _summary: 'count' }),
    { headers: { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache' } },
  );
  if (!upstream.ok) return 0;
  const body = await upstream.json();
  return Number(body?.total ?? 0);
}

/**
 * Every stored Bundle naming this patient, as HAPI's raw searchset.
 *
 * Same no-cache reasoning as `countBundlesFor`. The obvious optimisation —
 * `_elements=id`, to avoid pulling back Bundles that are tens of kilobytes
 * each — does NOT work on this server: it answers a SUBSETTED searchset
 * carrying `total` but NO `entry` array at all, so the ids come back empty and
 * nothing is deleted. Measured live. The full read is the price of getting the
 * ids, which is also why the list route below reuses this one fetch instead of
 * adding a second shape of the same query.
 */
async function searchBundlesFor(org: Organisation, patientId: string): Promise<unknown> {
  const upstream = await fetch(
    fhirUrl(org, 'Bundle', { identifier: patientId, _count: '200' }),
    { headers: { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache' } },
  );
  if (!upstream.ok) return {};
  return upstream.json();
}

/**
 * The ids of every stored Bundle naming this patient.
 *
 * Ids rather than a conditional delete: see the delete route for why the
 * advertised `conditionalDelete: multiple` cannot be relied on here.
 */
async function bundleIdsFor(org: Organisation, patientId: string): Promise<string[]> {
  const body: any = await searchBundlesFor(org, patientId);
  return (body?.entry ?? [])
    .map((e: any) => e?.resource?.id)
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * The stored Bundles naming this patient, as list-row summaries.
 *
 * What makes a saved document findable again: without this the only Bundle a
 * user ever sees is the one the save pipeline just produced. Patient-linked
 * rather than EHR-linked, so it answers even for a patient with no openEHR
 * record at all.
 */
app.get('/api/patients/:id/bundles', async (req, res) => {
  try {
    const body = await searchBundlesFor(orgOf(res), req.params.id);
    res.json({ patientId: req.params.id, bundles: bundleSummaries(body ?? {}) });
  } catch (err) {
    res.status(502).json({ error: 'Could not list stored Bundles', detail: reasonOf(err) });
  }
});

/**
 * The compositions that go when this patient does, and whether another Patient
 * keeps them.
 *
 * The same BSN registered twice gives two Patients one EHR. Deleting one of
 * them must not empty the record of the other, so its compositions then stay.
 */
async function compositionsToDelete(
  org: Organisation,
  patientId: string,
  patient: unknown,
): Promise<{ ehrId: string | null; uids: string[]; sharedWith: string[] }> {
  const found = await ehrIdForPatient(org, patientId, patient);
  // Going on without its answer would delete the patient and strand their record.
  if (found.status !== 200 && found.status !== 404) {
    throw new Error(`EHR lookup failed (HTTP ${found.status}): ${found.detail ?? ''}`);
  }
  const { ehrId } = found;

  const sharedWith = ehrId ? await otherPatientsWithEhr(org, patientId, ehrId) : [];
  const uids = sharedWith.length ? [] : await compositionUidsFor(org, ehrId);
  return { ehrId, uids, sharedWith };
}

/** Throws when HAPI can't say: deleting on a guess could empty someone's record. */
async function otherPatientsWithEhr(
  org: Organisation,
  patientId: string,
  ehrId: string,
): Promise<string[]> {
  const upstream = await fetch(
    // Without a system: there are two spellings of it, see `ehr-link.ts`.
    fhirUrl(org, 'Patient', { identifier: ehrId, _count: '50' }),
    { headers: { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache' } },
  );
  if (!upstream.ok) {
    throw new Error(`Could not check who else has EHR ${ehrId} (HTTP ${upstream.status})`);
  }
  const body: any = await upstream.json();
  return (body?.entry ?? [])
    .map((e: any) => e?.resource?.id)
    .filter((id: unknown): id is string => typeof id === 'string' && id !== patientId);
}

/**
 * What deleting this patient would remove.
 *
 * Exists so the confirmation dialog can name real numbers instead of hedging.
 * It resolves them through the same helpers the delete below uses, which is the
 * point: a dialog that promised different counts than the delete performed
 * would be worse than one that said nothing.
 */
app.get('/api/patients/:id/deletion-preview', async (req, res) => {
  const org = orgOf(res);
  try {
    const { status, patient, detail } = await readPatient(org, req.params.id);
    // A deleted patient is still answered for: what is left of them, if anything.
    if (status !== 200 && status !== 404) {
      return res.status(status).json({ error: 'Patient lookup failed', detail });
    }
    const { ehrId, uids, sharedWith } = await compositionsToDelete(org, req.params.id, patient);

    res.json({
      patientId: req.params.id,
      ehrId,
      compositions: uids.length,
      sharedWith,
      bundles: await countBundlesFor(org, req.params.id),
    });
  } catch (err) {
    res.status(502).json({ error: 'Could not read patient footprint', detail: reasonOf(err) });
  }
});

/**
 * Deletes a patient and everything attributable to them.
 *
 * Non-transactional, deliberately, and for the same reason `POST /api/patients`
 * is: there is no distributed transaction spanning EHRbase and HAPI, so the
 * honest choice is to report exactly what happened rather than to pretend a
 * rollback occurred. Every response carries a full report; a partial failure is
 * a 200 with a populated `failed[]`, not a bare error the caller must guess at.
 *
 * The ORDER is the load-bearing part. The patient goes LAST, so a failure
 * anywhere before it leaves a state the user can retry — they can still find
 * the patient in the list and press delete again. Deleting the patient first
 * would strand the compositions and Bundles behind an id nothing points to.
 *
 * Two limits are inherent rather than bugs. `DELETE /ehr/{id}` is 405 on this
 * CDR and the admin API is 403 with these credentials, so the EHR SHELL
 * SURVIVES — empty, but present. And composition deletion in openEHR is
 * logical: a deleted version is appended and the history is retained.
 */
app.delete('/api/patients/:id', async (req, res) => {
  const org = orgOf(res);
  const patientId = req.params.id;

  const report = {
    patientId,
    ehrId: null as string | null,
    /** Other Patients with the same EHR. If any, its compositions were kept. */
    sharedWith: [] as string[],
    compositions: { found: 0, deleted: 0, failed: [] as unknown[] },
    bundles: { found: 0, deleted: 0, failed: [] as unknown[] },
    patient: { deleted: false },
  };

  try {
    // Nothing is touched before this read. A patient who is not there is a
    // clean 404, not a half-run delete — which is what makes calling this
    // endpoint twice safe.
    const existing = await readPatient(org, patientId);
    if (existing.status === 404) {
      return res.status(404).json({ error: 'No such patient', patientId });
    }
    if (existing.status !== 200) {
      return res.status(existing.status).json({
        error: 'Patient lookup failed',
        detail: existing.detail,
      });
    }

    const {
      ehrId,
      uids: compositionUids,
      sharedWith,
    } = await compositionsToDelete(org, patientId, existing.patient);
    // Read once and reused for both `found` and the delete loop, so the report
    // can never claim to have found a different number than it acted on.
    const bundleIds = await bundleIdsFor(org, patientId);

    report.ehrId = ehrId;
    report.sharedWith = sharedWith;
    report.compositions.found = compositionUids.length;
    report.bundles.found = bundleIds.length;

    // 1. Compositions. Sequentially and individually caught: one composition
    //    the CDR refuses must not abort the rest of the delete, and the report
    //    has to be able to name which one it was.
    for (const uid of compositionUids) {
      try {
        // The FULL versioned uid, unsplit. It is the `preceding_version_uid`
        // the CDR requires here — unlike the PUT handler above, which splits it
        // because there the versioned half travels in `If-Match` instead.
        const upstream = await openehr(
          org,
          `ehr/${encodeURIComponent(ehrId as string)}/composition/${encodeURIComponent(uid)}`,
          {},
          { method: 'DELETE' },
        );

        // 404 means someone else already removed it — the desired end state.
        if (upstream.ok || upstream.status === 404) report.compositions.deleted += 1;
        else {
          report.compositions.failed.push({
            uid,
            status: upstream.status,
            detail: (await upstream.text()).slice(0, 300),
          });
        }
      } catch (err) {
        report.compositions.failed.push({ uid, status: 0, detail: (err as Error).message });
      }
    }

    // 2. Bundles, resolved to ids and deleted ONE BY ONE.
    //
    //    Not a conditional delete, despite this server's CapabilityStatement
    //    advertising `conditionalDelete: multiple` on Bundle. That declaration
    //    is not true here: a conditional delete matching two Bundles is refused
    //    with `412 HAPI-0962: ... because this search matched 2 resources`,
    //    because HAPI's `allow_multiple_delete` is off. Measured live — the
    //    single-match case succeeds, which is exactly what makes the capability
    //    look correct until a patient has a second Bundle.
    //
    //    Deleting by id also buys the same per-item reporting the compositions
    //    get: one Bundle HAPI refuses is named, and the rest still go.
    for (const bundleId of bundleIds) {
      try {
        const upstream = await fetch(fhirUrl(org, `Bundle/${encodeURIComponent(bundleId)}`), {
          method: 'DELETE',
          headers: { Accept: 'application/fhir+json' },
        });

        // 410 Gone is already-deleted — the end state we wanted.
        if (upstream.ok || upstream.status === 404 || upstream.status === 410) {
          report.bundles.deleted += 1;
        } else {
          report.bundles.failed.push({
            id: bundleId,
            status: upstream.status,
            detail: (await upstream.text()).slice(0, 300),
          });
        }
      } catch (err) {
        report.bundles.failed.push({ id: bundleId, status: 0, detail: (err as Error).message });
      }
    }

    // 3. The patient, last. Nothing in this stack references it — the stored
    //    Bundles carry no Patient resource and no subject — so referential
    //    integrity should not block, but a 409 is surfaced verbatim rather than
    //    escalated: `$expunge` is destructive and is the operator's call.
    const deleted = await fetch(fhirUrl(org, `Patient/${encodeURIComponent(patientId)}`), {
      method: 'DELETE',
      headers: { Accept: 'application/fhir+json' },
    });

    if (deleted.ok || deleted.status === 404 || deleted.status === 410) {
      report.patient.deleted = true;
      return res.json(report);
    }

    return res.status(deleted.status).json({
      ...report,
      error: 'Patient could not be deleted',
      detail: (await deleted.text()).slice(0, 500),
      hint:
        'HAPI refused the delete, usually because something still references ' +
        'the Patient. $expunge can force it, but it is irreversible and is not ' +
        'attempted automatically.',
    });
  } catch (err) {
    res.status(502).json({ ...report, error: 'Patient deletion failed', detail: reasonOf(err) });
  }
});

// --- EHRs & compositions ----------------------------------------------------

/** Creates a bare EHR, optionally linked to a patient. */
app.post('/api/ehr', (req, res) =>
  forward(res, openehrUrl(orgOf(res), 'ehr'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(ehrStatusFor(req.body?.patientId)),
  }),
);

/**
 * Compositions in one EHR, newest first, grouped by template.
 *
 * The grouping is done here in JS because EHRbase's AQL engine does NOT support
 * `GROUP BY` — it is a parse error, verified against this server. Both shapes
 * are returned: `compositions` flat for anything that wants a list, `groups`
 * for the template-keyed browser.
 */
app.get('/api/ehr/:ehrId/compositions', async (req, res) => {
  try {
    const result = await aql(
      orgOf(res),
      `SELECT c/uid/value, c/name/value, c/context/start_time/value, ` +
        `c/archetype_details/template_id/value ` +
        `FROM EHR e[ehr_id/value=$ehrId] CONTAINS COMPOSITION c ` +
        `ORDER BY c/context/start_time/value DESC`,
      { ehrId: req.params.ehrId },
    );

    const compositions = (result.rows ?? []).map(([uid, name, startTime, templateId]) => ({
      uid: String(uid ?? ''),
      name: String(name ?? ''),
      startTime: String(startTime ?? ''),
      templateId: String(templateId ?? '(no template)'),
    }));

    const byTemplate = new Map<string, typeof compositions>();
    for (const c of compositions) {
      const bucket = byTemplate.get(c.templateId);
      if (bucket) bucket.push(c);
      else byTemplate.set(c.templateId, [c]);
    }

    res.json({
      compositions,
      groups: [...byTemplate.entries()].map(([templateId, items]) => ({
        templateId,
        count: items.length,
        compositions: items,
      })),
    });
  } catch (err) {
    res.status(502).json({ error: 'Could not list compositions', detail: reasonOf(err) });
  }
});

/**
 * Stores a composition. `templateId` is a per-request parameter, not a server
 * constant: the Compositions view is template-driven, so the same BFF has to
 * serve whichever template the form was built from.
 */
app.post('/api/ehr/:ehrId/composition', (req, res) => {
  const templateId = String(req.query.templateId ?? '');
  if (!templateId) {
    return res.status(400).json({
      error: 'templateId is required',
      hint: 'POST /api/ehr/:ehrId/composition?templateId=EPS%20Patient%20Summary',
    });
  }

  return writeFlat(res, `ehr/${encodeURIComponent(req.params.ehrId)}/composition`, templateId, {
    method: 'POST',
    flat: req.body,
  });
});

/**
 * Reads one composition back.
 *
 * `?format=canonical` opts into the canonical RM representation; anything else
 * (including no parameter) stays FLAT. The default is deliberate: the save
 * pipeline's read-back diff compares FLAT keys, so changing it would silently
 * break that comparison. Canonical is a SECOND representation for a different
 * consumer — openFHIR sniffs the payload shape (`_type: COMPOSITION` means
 * canonical) — not a replacement, so it is requested explicitly by whoever
 * needs it. EHRbase returns canonical when the `format` parameter is omitted.
 */
/**
 * Updates a composition — a NEW VERSION of an existing one.
 *
 * Distinct from the POST above, and not interchangeable with it. EHRbase
 * addresses a create and an update differently: POST mints a new composition,
 * while PUT targets the VERSIONED OBJECT id (the uid with its `::domain::N`
 * suffix removed) and requires `If-Match` naming the exact version being
 * replaced. Sending an edited composition back through POST re-submits its
 * existing `_uid` as if it were new, which EHRbase rejects with
 * `412 Provided Id … already exists`.
 *
 * `If-Match` is what makes the update safe rather than last-write-wins: if the
 * composition changed since it was loaded, the precondition fails instead of
 * silently overwriting the other edit.
 */
app.put('/api/ehr/:ehrId/composition/:uid', (req, res) => {
  const templateId = String(req.query.templateId ?? '');
  if (!templateId) {
    return res.status(400).json({
      error: 'templateId is required',
      hint: 'PUT /api/ehr/:ehrId/composition/:uid?templateId=EPS%20Patient%20Summary',
    });
  }

  // The path takes the versioned OBJECT id; `If-Match` takes the full versioned
  // uid. Splitting here keeps that asymmetry in one place.
  const versionedUid = req.params.uid;
  const objectId = versionedUid.split('::')[0];

  return writeFlat(
    res,
    `ehr/${encodeURIComponent(req.params.ehrId)}/composition/${encodeURIComponent(objectId)}`,
    templateId,
    { method: 'PUT', headers: { 'If-Match': versionedUid }, flat: req.body },
  );
});

app.get('/api/ehr/:ehrId/composition/:uid', (req, res) => {
  const canonical = String(req.query.format ?? '').toLowerCase() === 'canonical';
  const path =
    `ehr/${encodeURIComponent(req.params.ehrId)}/composition/` +
    encodeURIComponent(req.params.uid);
  return canonical ? forward(res, openehrUrl(orgOf(res), path)) : readFlat(res, path);
});

// --- openFHIR mapping -------------------------------------------------------

/**
 * Maps a composition to a FHIR Bundle via FHIR Connect.
 *
 * Since openFHIR 3.0.0 this goes through the root-level `$tofhir` FHIR
 * operation, not the legacy `/openfhir/tofhir` mapping API. The operation
 * takes a Parameters resource whose `composition` parameter carries the
 * composition STRINGIFIED (flat or canonical — the engine still deduces the
 * payload type from the parsed shape, so the JSON round-trip here is
 * shape-preserving and safe). The browser keeps posting the bare composition;
 * the envelope is this hop's concern. `templateId` names the FhirConnect
 * context, and both it and the OPT must be registered in openFHIR — not
 * merely in EHRbase — or the engine answers 400 (no context) or 500 (no OPT).
 *
 * Unlike the legacy endpoint, the returned Bundle also carries an
 * engine-generated Provenance entry (and OperationOutcome warnings when
 * mapping is lossy); both are stored and counted like any other resource.
 *
 * The `\\$` in the route is not decoration: Express 4's path-to-regexp leaves
 * `$` unescaped in the compiled regex, where it anchors end-of-string — a
 * bare '/api/openfhir/$tofhir' route never matches anything.
 */
app.post('/api/openfhir/\\$tofhir', (req, res) => {
  const templateId = String(req.query.templateId ?? '');
  if (!templateId) {
    return res.status(400).json({
      error: 'templateId is required',
      hint: 'POST /api/openfhir/$tofhir?templateId=EPS%20Patient%20Summary',
    });
  }

  const url = new URL(`${OPENFHIR_BASE.replace(/\/$/, '')}/$tofhir`);
  url.searchParams.set('templateId', templateId);

  return forwardOpenFhir(res, url.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify({
      resourceType: 'Parameters',
      parameter: [{ name: 'composition', valueString: JSON.stringify(req.body) }],
    }),
  });
});

// --- FHIR Bundles -----------------------------------------------------------

/**
 * The IPS Composition profile, and the reason storing a Bundle needs care.
 *
 * This stack's HAPI is not stock: it carries the openFHIR interceptor, whose
 * `fhir-create-filter.intercepted-profiles` lists exactly this URL. A Bundle
 * whose Composition still declares it is not stored as a Bundle at all — the
 * interceptor maps it back to openEHR and commits it to EHRbase as a NEW
 * composition, answering with a composition URL and no Bundle id. Persisting a
 * freshly mapped Bundle would therefore duplicate the composition on every
 * single save.
 *
 * (An earlier version of this comment added "into a CDR whose composition
 * DELETE is disabled". That was wrong: `OPTIONS` on a composition reports
 * `Allow: PUT,DELETE,GET,HEAD,OPTIONS`, and patient deletion above relies on
 * it. Duplicated compositions would be cleanable — just silently wrong.)
 *
 * Verified against the running stack, which is the only way this is knowable.
 */
const IPS_COMPOSITION_PROFILE =
  'http://hl7.org/fhir/uv/ips/StructureDefinition/Composition-uv-ips';

/**
 * Strips the profile that triggers the interceptor, leaving everything else —
 * including the Bundle's own IPS profile — untouched.
 *
 * The cost is honest and bounded: the STORED copy is no longer profile-tagged
 * as an IPS Composition. What makes it a patient summary clinically — the
 * document type, the LOINC code, the section order and every clinical resource
 * — is preserved, and the viewer renders from those. The alternative was
 * writing a duplicate composition to the CDR on every save.
 */
function stripInterceptedProfile(bundle: any): any {
  if (!bundle || !Array.isArray(bundle.entry)) return bundle;

  return {
    ...bundle,
    entry: bundle.entry.map((entry: any) => {
      const profiles = entry?.resource?.meta?.profile;
      if (entry?.resource?.resourceType !== 'Composition' || !Array.isArray(profiles)) {
        return entry;
      }

      const kept = profiles.filter((p: unknown) => p !== IPS_COMPOSITION_PROFILE);
      if (kept.length === profiles.length) return entry;

      const meta = { ...entry.resource.meta };
      if (kept.length) meta.profile = kept;
      else delete meta.profile;

      const resource = { ...entry.resource, meta };
      if (!Object.keys(meta).length) delete resource.meta;

      return { ...entry, resource };
    }),
  };
}

/**
 * Stores a mapped Bundle. See `stripInterceptedProfile` for why it is edited.
 *
 * `?patientId=` is optional on purpose: without it the request behaves exactly
 * as it always has, so every existing caller keeps working unchanged. With it
 * the Bundle becomes attributable, which is what makes patient deletion able to
 * find and remove it. `?compositionUid=` is optional for the same reason: with
 * it the Bundle also names the composition it was mapped from, which is what
 * lets the compositions view nest it under its source.
 */
app.post('/api/fhir/Bundle', (req, res) => {
  const patientId = req.query.patientId ? String(req.query.patientId) : '';
  const compositionUid = req.query.compositionUid ? String(req.query.compositionUid) : '';

  let bundle = stripInterceptedProfile(req.body);
  if (patientId) bundle = identifyBundleWithPatient(bundle, patientId);
  if (compositionUid) bundle = linkBundleToComposition(bundle, compositionUid);

  return forwardFhir(res, fhirUrl(orgOf(res), 'Bundle'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/fhir+json', Prefer: 'return=representation' },
    body: JSON.stringify(bundle),
  });
});

app.get('/api/fhir/Bundle/:id', (req, res) =>
  forwardFhir(res, fhirUrl(orgOf(res), `Bundle/${encodeURIComponent(req.params.id)}`)),
);

/** The golden FLAT fixture — the seeding source and the test baseline. */
app.get('/api/golden', async (_req, res) => {
  try {
    const file = resolve(FIXTURES_DIR, 'eps.example.flat.json');
    res.type('application/json').send(await readFile(file, 'utf8'));
  } catch (err) {
    res.status(500).json({ error: 'golden fixture missing', detail: (err as Error).message });
  }
});

// --- 404s -------------------------------------------------------------------

/**
 * Unknown /api routes answer JSON, not Express's default HTML error page.
 *
 * Every client helper in the SPA parses the response body as JSON to build its
 * error message. Express's stock 404 is an HTML document, so a mistyped or
 * removed endpoint surfaces in the UI as a JSON syntax error — which points at
 * the parser rather than at the missing route, and hides the actual status.
 *
 * Registered before the static handler so it wins for /api paths (the SPA
 * fallback below deliberately never matches them).
 */
app.use('/api', (req, res) => {
  res.status(404).json({
    error: 'No such endpoint',
    detail: `${req.method} /api${req.path}`,
  });
});

// --- static SPA -------------------------------------------------------------

/**
 * Serves the built SPA from the same process, when STATIC_DIR is set.
 *
 * Registered LAST so it can never shadow an /api route: express matches in
 * registration order, and the history fallback below answers anything, so
 * mounting it earlier would swallow API calls and return index.html for them.
 */
if (STATIC_DIR) {
  const staticRoot = resolve(STATIC_DIR);
  if (!existsSync(staticRoot)) {
    // Fail at startup, not on the first page load: an image built without the
    // SPA should not come up looking healthy and then 404 every request.
    console.error(`[bff] STATIC_DIR does not exist: ${staticRoot}`);
    process.exit(1);
  }

  app.use(express.static(staticRoot));

  /**
   * History fallback for the SPA.
   *
   * Routing is hash-based (`#/patients/...`), so the server only ever sees `/`
   * in normal use. This exists for the cases that still reach the server with a
   * path — a stale bookmark, a manually typed URL — which would otherwise 404
   * inside a single-page app that could have rendered them.
   *
   * Scoped to GET and to non-/api paths so a mistyped API call still returns a
   * JSON 404 rather than a page of HTML that the fetch layer cannot parse.
   */
  app.get(/^(?!\/api\/).*/, (req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(resolve(staticRoot, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`[bff] listening on http://localhost:${PORT}`);
  for (const { name, cdr, fhirBase } of ORGANISATIONS) {
    console.log(`[bff] ${name}: ${cdr.name} -> ${cdr.baseUrl}, FHIR -> ${fhirBase}`);
  }
  console.log(`[bff] openFHIR-> ${OPENFHIR_BASE}`);
  console.log(`[bff] OIDC    -> ${OIDC_TOKEN_URL} (client ${OIDC_CLIENT_ID})`);
  if (STATIC_DIR) console.log(`[bff] SPA     -> ${resolve(STATIC_DIR)}`);
  console.log(
    `[bff] auth    -> ${
      REQUIRE_AUTH ? 'REQUIRED (proxy identity header)' : 'NOT ENFORCED (local dev only)'
    }`,
  );
});
