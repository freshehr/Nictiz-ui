/**
 * The organisations this EMR can work as.
 *
 * An organisation is a patient registry plus an openEHR server (CDR): on a
 * federated health stack each one is a HAPI tenant (`/fhir/org-a`) with a CDR
 * of its own, and neither sees anything of the others. A stack without
 * federation has no tenants and one CDR, which is ONE organisation here — so
 * every route works with "the organisation of this request" and there is no
 * second code path for the simple stack.
 *
 * Pure, like `ehr-link.ts` and `identity.ts`: `index.ts` listens on import, so
 * anything worth a unit test lives outside it.
 */

export type DialectName = 'ehrbase' | 'better';

export interface Cdr {
  /**
   * The CDR's id in the stack's `cdrs.yml`, which HAPI writes next to every EHR
   * id it puts on a Patient. Undefined means "whichever CDR HAPI used", for a
   * stack that has only one.
   */
  id?: string;
  /** What the user sees. */
  name: string;
  /** Base of the openEHR REST API, including `/rest/openehr/v1`. */
  baseUrl: string;
  dialect: DialectName;
  /** The CDR's id in Unio's registry, when it isn't `id`. See `region.ts`. */
  unioNode?: string;
}

export interface Organisation {
  id: string;
  name: string;
  /** Organisations in one community share a patient index (Idem). */
  community?: number;
  /** FHIR base including the tenant. */
  fhirBase: string;
  cdr: Cdr;
}

export type Env = Record<string, string | undefined>;

const DEFAULT_EHRBASE_BASE = 'http://localhost:8082/ehrbase/rest/openehr/v1';
const DEFAULT_FHIR_BASE = 'http://localhost:8080/fhir';
const DEFAULT_STACK_EDGE = 'https://localhost';

const trimSlash = (url: string) => url.replace(/\/+$/, '');
const isOn = (value: string | undefined) => /^(1|true|yes)$/i.test(value ?? '');

/**
 * The organisations for this process. The first one is the default.
 *
 * 1. `ORGANISATIONS`, a JSON list: what a deployment sets.
 * 2. `FEDERATION=1` / `BETTER=1`: the local stack, with the switches its own
 *    `make up` takes.
 * 3. Otherwise one organisation, from `EHRBASE_BASE` and `FHIR_BASE`.
 *
 * Throws on anything malformed. A deployment that silently dropped one
 * organisation, or paired one with the wrong CDR, would file clinical data in
 * the wrong place; not starting is the better failure.
 */
export function organisationsFrom(env: Env): Organisation[] {
  if (env.ORGANISATIONS?.trim()) return parseOrganisations(env.ORGANISATIONS);

  const ehrbaseBase = trimSlash(env.EHRBASE_BASE || DEFAULT_EHRBASE_BASE);
  const fhirBase = trimSlash(env.FHIR_BASE || DEFAULT_FHIR_BASE);
  const better = isOn(env.BETTER);

  if (better || isOn(env.FEDERATION)) {
    // FHIR_BASE may already name organisation A's tenant: that is what this app
    // needed on a federated stack before it knew organisations.
    const fhirRoot = fhirBase.replace(/\/org-a$/, '');
    // Only the first EHRbase has a port of its own on the host. The others are
    // reached through the stack's nginx.
    const edge = trimSlash(env.STACK_EDGE || DEFAULT_STACK_EDGE);

    const organisations: Organisation[] = [
      {
        id: 'org-a',
        name: 'Organisation A',
        community: 1,
        fhirBase: `${fhirRoot}/org-a`,
        cdr: {
          id: 'local',
          name: 'EHRbase',
          baseUrl: ehrbaseBase,
          dialect: 'ehrbase',
          unioNode: 'ehrbase',
        },
      },
      {
        id: 'org-b',
        name: 'Organisation B',
        community: 1,
        fhirBase: `${fhirRoot}/org-b`,
        cdr: {
          id: 'ehrbase2',
          name: 'EHRbase 2',
          baseUrl: `${edge}/ehrbase2/rest/openehr/v1`,
          dialect: 'ehrbase',
        },
      },
    ];
    if (better) {
      organisations.push({
        id: 'org-c',
        name: 'Organisation C',
        community: 2,
        fhirBase: `${fhirRoot}/org-c`,
        cdr: {
          id: 'better',
          name: 'Better',
          baseUrl: `${edge}/better/rest/openehr/v1`,
          dialect: 'better',
        },
      });
    }
    return organisations;
  }

  return [
    {
      id: 'default',
      name: 'Default',
      fhirBase,
      cdr: { name: 'EHRbase', baseUrl: ehrbaseBase, dialect: 'ehrbase' },
    },
  ];
}

function parseOrganisations(json: string): Organisation[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch (err) {
    throw new Error(`ORGANISATIONS is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(list) || !list.length) {
    throw new Error('ORGANISATIONS must be a JSON list with at least one organisation');
  }

  const seen = new Set<string>();
  return list.map((entry: any, index) => {
    const where = `ORGANISATIONS[${index}]`;
    const text = (value: unknown, field: string): string => {
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`${where}.${field} is missing`);
      }
      return value.trim();
    };
    const url = (value: unknown, field: string): string => {
      const base = text(value, field);
      if (!URL.canParse(base)) throw new Error(`${where}.${field} is not a URL: ${base}`);
      return trimSlash(base);
    };

    const id = text(entry?.id, 'id');
    // The id travels in the page's URL and in a header.
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error(`${where}.id may only contain letters, digits, - and _: ${id}`);
    }
    if (seen.has(id)) throw new Error(`${where}.id is used twice: ${id}`);
    seen.add(id);

    const dialect = text(entry?.cdr?.dialect, 'cdr.dialect');
    if (dialect !== 'ehrbase' && dialect !== 'better') {
      throw new Error(`${where}.cdr.dialect must be "ehrbase" or "better": ${dialect}`);
    }

    return {
      id,
      name: text(entry?.name, 'name'),
      community: typeof entry?.community === 'number' ? entry.community : undefined,
      fhirBase: url(entry?.fhirBase, 'fhirBase'),
      cdr: {
        // Required here: with several CDRs it is what tells a wrong pairing.
        id: text(entry?.cdr?.id, 'cdr.id'),
        name: text(entry?.cdr?.name, 'cdr.name'),
        baseUrl: url(entry?.cdr?.baseUrl, 'cdr.baseUrl'),
        dialect,
        unioNode:
          entry?.cdr?.unioNode === undefined ? undefined : text(entry.cdr.unioNode, 'cdr.unioNode'),
      },
    };
  });
}

/**
 * The organisation a request names, or the default when it names none.
 *
 * Null for an unknown id, never the default: answering for another
 * organisation than the one asked for would show, or store, the wrong
 * patient's data.
 */
export function selectOrganisation(
  organisations: Organisation[],
  requested: string | undefined,
): Organisation | null {
  const id = requested?.trim();
  if (!id) return organisations[0] ?? null;
  return organisations.find((o) => o.id === id) ?? null;
}
