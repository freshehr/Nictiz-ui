/**
 * A patient's compositions at every organisation, through Unio.
 *
 * Unio is the stack's openEHR gateway. Given a BSN it asks the patient index of
 * each community (Idem) which EHR the person has where, sends one query to those
 * CDRs and merges the answers. So this app needs no access to another
 * organisation's CDR, and no list of who has which patients.
 *
 * What it must never do is look complete when it isn't: a CDR that didn't answer
 * is a gap in someone's history. Every organisation therefore comes back with
 * what became of the question there.
 *
 * Pure, like `organisation.ts`: the HTTP half stays in index.ts.
 */

import type { Env, Organisation } from './organisation';

const BSN_SYSTEM = 'http://fhir.nl/fhir/NamingSystem/bsn';

/**
 * Unio's address up to and including `/v1`, or `''` for a stack without it.
 *
 * Not guessed for a deployment that sets `ORGANISATIONS`: that one says so itself.
 */
export function unioBaseFrom(env: Env, organisations: Organisation[]): string {
  const set = env.UNIO_BASE?.trim();
  if (set) return set.replace(/\/+$/, '');
  if (env.ORGANISATIONS?.trim() || organisations.length < 2) return '';
  return `${(env.STACK_EDGE || 'https://localhost').replace(/\/+$/, '')}/unio/v1`;
}

/** The only identifier the organisations have in common. */
export function bsnOf(patient: unknown): string | null {
  const identifiers = (patient as { identifier?: unknown })?.identifier;
  if (!Array.isArray(identifiers)) return null;
  const bsn = identifiers.find((i) => i?.system === BSN_SYSTEM)?.value;
  return typeof bsn === 'string' && bsn.trim() ? bsn.trim() : null;
}

/** Unio resolves the subject to an EHR per CDR; the BSN goes in as `$bsn`. */
export const REGION_AQL =
  'SELECT c/uid/value AS uid, c/name/value AS name, c/context/start_time/value AS start_time, ' +
  'c/archetype_details/template_id/value AS template_id, c/composer/name AS composer, ' +
  'e/ehr_id/value AS ehr_id ' +
  'FROM EHR e CONTAINS COMPOSITION c ' +
  'WHERE e/ehr_status/subject/external_ref/id/value = $bsn';

export interface RegionSource {
  /** The organisation's id here, or undefined for one this app can't work as. */
  organisation?: string;
  name: string;
  community?: number;
  /**
   * `answered`, possibly with nothing; `unknown`, the person isn't registered
   * there; `silent`, it is not known what they have there.
   */
  status: 'answered' | 'unknown' | 'silent';
  count: number;
  detail?: string;
}

export interface RegionComposition {
  uid: string;
  name: string;
  startTime: string;
  templateId: string;
  composer: string;
  ehrId: string;
  organisation?: string;
  organisationName: string;
}

export interface Region {
  sources: RegionSource[];
  compositions: RegionComposition[];
}

/** Unio's answer to `REGION_AQL`, in terms of this app's organisations. */
export function regionFrom(answer: unknown, organisations: Organisation[]): Region {
  const { columns = [], rows = [], meta } = (answer ?? {}) as {
    columns?: { name: string }[];
    rows?: unknown[][];
    meta?: { federation?: { endpoints?: any[]; row_endpoints?: string[][] } };
  };
  const endpoints = meta?.federation?.endpoints ?? [];
  // Without these there is no telling whose data a row is, or what is missing.
  if (!endpoints.length) throw new Error('Unio did not say which CDRs it asked');

  const byEndpoint = new Map<string, { organisation?: string; name: string }>();
  const sources = endpoints.map((e): RegionSource => {
    const org = organisations.find((o) => (o.cdr.unioNode ?? o.cdr.id) === e.node_id);
    const name = org?.name ?? e.organisation ?? e.id;
    byEndpoint.set(e.id, { organisation: org?.id, name });
    const status =
      e.status === 'active' ? 'answered' : e.status === 'not-resolved' ? 'unknown' : 'silent';
    return {
      organisation: org?.id,
      name,
      community: org?.community,
      status,
      count: 0,
      detail: status === 'silent' ? String(e.error ?? e.status) : undefined,
    };
  });

  // One that Unio leaves out, because it was excluded there or never registered,
  // is a gap as well.
  for (const org of organisations) {
    if (sources.some((s) => s.organisation === org.id)) continue;
    sources.push({
      organisation: org.id,
      name: org.name,
      community: org.community,
      status: 'silent',
      count: 0,
      detail: 'Unio did not ask it',
    });
  }

  const at = (name: string) => columns.findIndex((c) => c.name === name);
  const [uid, title, start, template, composer, ehr] = [
    'uid',
    'name',
    'start_time',
    'template_id',
    'composer',
    'ehr_id',
  ].map(at);

  const compositions = rows.map((row, i): RegionComposition => {
    const text = (column: number) => String(row[column] ?? '');
    const endpoint = meta?.federation?.row_endpoints?.[i]?.[0] ?? '';
    const origin = byEndpoint.get(endpoint);
    if (!origin) throw new Error('Unio returned a composition without saying where it is from');
    const source = sources[endpoints.findIndex((e) => e.id === endpoint)];
    source.count += 1;
    return {
      uid: text(uid),
      name: text(title),
      startTime: text(start),
      templateId: text(template),
      composer: text(composer),
      ehrId: text(ehr),
      organisation: origin.organisation,
      organisationName: origin.name,
    };
  });

  // Here and not in AQL: each CDR writes times with its own offset, or without.
  const time = (c: RegionComposition) => Date.parse(c.startTime) || 0;
  compositions.sort((a, b) => time(b) - time(a));
  sources.sort((a, b) => a.name.localeCompare(b.name));
  return { sources, compositions };
}
