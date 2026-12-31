/**
 * Where Better's openEHR server differs from EHRbase.
 *
 * Both speak the openEHR REST API, but not the same dialect of it. The app's
 * forms and views are written against EHRbase's, so everything here translates
 * Better to that and back; nothing outside the BFF knows that Better exists.
 * Every difference was measured against Better 4.12.2 and EHRbase 2.37.0:
 *
 *                       EHRbase                       Better
 *   FLAT                `?format=FLAT`                a media type; the query is ignored
 *   template of a FLAT  `?templateId=`                `ctx/template_id` in the body
 *   AQL parameters      quoted by the server          pasted into the query as they are
 *   web template keys   `rmType`, `nodeId`, …         `rm_type`, `node_id`, …
 *   identifier          `udi|id`                      reads back as `udi`
 *   text or code        `result|other`                `result`, and refuses `|other`
 *
 * The last two are the dangerous ones. Left alone, the form of a stored
 * composition opens with those fields empty, and saving it removes them.
 */

import type { DialectName } from './organisation';

export type Flat = Record<string, unknown>;

export const BETTER_FLAT = 'application/openehr.wt.flat+json';

// --- web template -------------------------------------------------------------

const TEMPLATE_KEYS: Record<string, string> = {
  template_id: 'templateId',
  sem_ver: 'semVer',
  default_language: 'defaultLanguage',
  rm_type: 'rmType',
  node_id: 'nodeId',
  localized_name: 'localizedName',
  localized_names: 'localizedNames',
  localized_descriptions: 'localizedDescriptions',
  localized_labels: 'localizedLabels',
  in_context: 'inContext',
  list_open: 'listOpen',
  depends_on: 'dependsOn',
};

/** Keyed by language or by free text, so their keys are data, not field names. */
const VERBATIM = new Set([
  'localizedNames',
  'localizedDescriptions',
  'localizedLabels',
  'annotations',
]);

/** A web template with EHRbase's key names, whichever server it came from. */
export function normaliseWebTemplate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normaliseWebTemplate);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const name = TEMPLATE_KEYS[key] ?? key;
      return [name, VERBATIM.has(name) ? child : normaliseWebTemplate(child)];
    }),
  );
}

// --- FLAT keys ------------------------------------------------------------------

/** The suffix EHRbase uses where Better uses none, by FLAT path without indexes. */
export type ImpliedSuffixes = Map<string, 'id' | 'other'>;

interface TemplateNode {
  id?: string;
  rmType?: string;
  inputs?: { suffix?: string }[];
  children?: TemplateNode[];
}

/**
 * Which fields of a (normalised) Better web template have an implied suffix.
 *
 * `other` only where Better types the field as DV_TEXT: a DV_CODED_TEXT with an
 * "other" input keeps `|other` on both servers.
 */
export function impliedSuffixes(webTemplate: unknown): ImpliedSuffixes {
  const suffixes: ImpliedSuffixes = new Map();

  const visit = (node: TemplateNode, parent: string): void => {
    const path = parent ? `${parent}/${node.id}` : String(node.id);
    if (node.rmType === 'DV_IDENTIFIER') suffixes.set(path, 'id');
    else if (node.rmType === 'DV_TEXT' && node.inputs?.some((i) => i.suffix === 'other')) {
      suffixes.set(path, 'other');
    }
    for (const child of node.children ?? []) visit(child, path);
  };

  const tree = (webTemplate as { tree?: TemplateNode } | null)?.tree;
  if (tree) visit(tree, '');
  return suffixes;
}

const withoutIndexes = (path: string) => path.replace(/:\d+/g, '');

/** A FLAT composition as Better returns it, with the keys EHRbase would use. */
export function flatFromBetter(flat: Flat, suffixes: ImpliedSuffixes): Flat {
  return Object.fromEntries(
    Object.entries(flat).map(([key, value]) => {
      const suffix = key.includes('|') ? undefined : suffixes.get(withoutIndexes(key));
      return [suffix ? `${key}|${suffix}` : key, value];
    }),
  );
}

/**
 * A FLAT composition with EHRbase's keys, as Better accepts it.
 *
 * `|id` stays: Better takes it, although it doesn't return it. The template id
 * goes into the body because Better's header for it (`openEHR-TEMPLATE_ID`) has
 * an underscore, and nginx drops such headers.
 */
export function flatToBetter(flat: Flat, suffixes: ImpliedSuffixes, templateId: string): Flat {
  const out: Flat = { 'ctx/template_id': templateId };
  for (const [key, value] of Object.entries(flat)) {
    const bare = key.endsWith('|other') ? key.slice(0, -'|other'.length) : null;
    const implied = bare !== null && suffixes.get(withoutIndexes(bare)) === 'other';
    out[implied ? bare : key] = value;
  }
  return out;
}

// --- AQL --------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * AQL parameters as this server needs them.
 *
 * Better pastes a value into the query text as it is: without quotes a UUID is
 * a syntax error, and with them anything containing a quote would become part
 * of the query. The app only ever passes EHR ids, so nothing but a UUID goes
 * through.
 */
export function aqlParameters(
  dialect: DialectName,
  parameters: Record<string, string>,
): Record<string, string> {
  if (dialect !== 'better') return parameters;

  return Object.fromEntries(
    Object.entries(parameters).map(([name, value]) => {
      if (!UUID.test(value)) throw new Error(`Not an EHR id: ${JSON.stringify(value.slice(0, 80))}`);
      return [name, `'${value}'`];
    }),
  );
}
