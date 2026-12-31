/**
 * Which organisations there are, and which one a request or a URL is for.
 *
 * What matters most here is what must NOT happen: an unknown organisation
 * quietly becoming the default one, or a broken configuration dropping one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { organisationsFrom, selectOrganisation } from '../../server/organisation';
import {
  activeOrganisation,
  apiFetch,
  loadOrganisations,
  organisationInfo,
  setActiveOrganisation,
  withOrganisation,
} from '../../src/openehr/organisation';
import { parseRoute } from '../../src/shell';

const VALID = {
  id: 'org-x',
  name: 'X',
  community: 1,
  fhirBase: 'http://hapi:8080/fhir/org-x/',
  cdr: { id: 'local', name: 'EHRbase', baseUrl: 'http://ehrbase:8080/v1', dialect: 'ehrbase' },
};
const configured = (...list: unknown[]) => organisationsFrom({ ORGANISATIONS: JSON.stringify(list) });

describe('organisationsFrom', () => {
  it('is one organisation on a stack without federation, from the settings it always had', () => {
    const list = organisationsFrom({ FHIR_BASE: 'http://h/fhir', EHRBASE_BASE: 'http://e/v1' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ fhirBase: 'http://h/fhir', cdr: { baseUrl: 'http://e/v1' } });
    // Whichever CDR HAPI used is the right one when there is only one.
    expect(list[0].cdr.id).toBeUndefined();
  });

  it('follows the switches of the local stack', () => {
    const ids = (env: Record<string, string>) => organisationsFrom(env).map((o) => o.id);
    expect(ids({ FEDERATION: '1' })).toEqual(['org-a', 'org-b']);
    expect(ids({ BETTER: '1' })).toEqual(['org-a', 'org-b', 'org-c']);
    expect(ids({ FEDERATION: '0' })).toEqual(['default']);
  });

  it('finds the tenants when FHIR_BASE already names one', () => {
    const list = organisationsFrom({ FEDERATION: '1', FHIR_BASE: 'http://h/fhir/org-a' });
    expect(list.map((o) => o.fhirBase)).toEqual(['http://h/fhir/org-a', 'http://h/fhir/org-b']);
  });

  it('takes a configured list over everything else', () => {
    const list = organisationsFrom({ ORGANISATIONS: JSON.stringify([VALID]), BETTER: '1' });
    expect(list.map((o) => o.id)).toEqual(['org-x']);
    expect(list[0].fhirBase).toBe('http://hapi:8080/fhir/org-x');
  });

  it.each([
    ['not JSON', () => organisationsFrom({ ORGANISATIONS: '{' })],
    ['an empty list', () => configured()],
    ['a duplicate id', () => configured(VALID, VALID)],
    ['an id that is unsafe in a URL', () => configured({ ...VALID, id: 'a&b' })],
    ['no FHIR base', () => configured({ ...VALID, fhirBase: '' })],
    ['an unknown dialect', () => configured({ ...VALID, cdr: { ...VALID.cdr, dialect: 'x' } })],
    ['no CDR id', () => configured({ ...VALID, cdr: { ...VALID.cdr, id: undefined } })],
  ])('refuses to start with %s', (_what, start) => {
    expect(start).toThrow('ORGANISATIONS');
  });
});

describe('selectOrganisation', () => {
  const list = organisationsFrom({ FEDERATION: '1' });

  it('is the default when the request names none', () => {
    expect(selectOrganisation(list, undefined)?.id).toBe('org-a');
    expect(selectOrganisation(list, 'org-b')?.id).toBe('org-b');
  });

  it('is nothing, not the default, for an unknown one', () => {
    expect(selectOrganisation(list, 'org-z')).toBeNull();
  });
});

describe('the organisation in the URL', () => {
  const fetched = vi.fn();

  beforeEach(async () => {
    fetched.mockReset().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            default: 'org-a',
            organisations: [
              { id: 'org-a', name: 'A', cdr: 'EHRbase' },
              { id: 'org-b', name: 'B', cdr: 'EHRbase 2' },
            ],
          }),
        ),
    );
    vi.stubGlobal('fetch', fetched);
    await loadOrganisations();
    fetched.mockClear();
  });
  afterEach(() => {
    setActiveOrganisation('');
    vi.unstubAllGlobals();
  });

  const sentHeader = () => (fetched.mock.lastCall![1].headers as Headers).get('X-Organisation');

  it('is read from any route', () => {
    expect(parseRoute('#/patients?org=org-b').organisation).toBe('org-b');
    expect(parseRoute('#/patients/1/compositions/new?template=T&org=org-b')).toMatchObject({
      view: 'form',
      templateId: 'T',
      organisation: 'org-b',
    });
    expect(parseRoute('#/patients').organisation).toBeUndefined();
  });

  it('is added to every route, except for the default one', () => {
    setActiveOrganisation('org-b');
    expect(withOrganisation('#/patients')).toBe('#/patients?org=org-b');
    expect(withOrganisation('#/x?template=T')).toBe('#/x?template=T&org=org-b');
    expect(withOrganisation('#/patients', 'org-a')).toBe('#/patients');
  });

  it('goes along with every request', async () => {
    setActiveOrganisation('org-b');
    await apiFetch('/api/patients', { headers: { 'Content-Type': 'application/json' } });
    expect(sentHeader()).toBe('org-b');

    setActiveOrganisation('org-a');
    expect(activeOrganisation()).toBe('');
    await apiFetch('/api/patients');
    // By name, though the URL leaves it out: the default can change while a tab is open.
    expect(sentHeader()).toBe('org-a');
  });

  it('can be held on to by work that outlives the page it started on', async () => {
    await apiFetch('/api/fhir/Bundle', {}, 'org-b');
    expect(sentHeader()).toBe('org-b');
  });

  it('is still sent when it is unknown, so the BFF can refuse it', async () => {
    setActiveOrganisation('org-z');
    expect(organisationInfo()).toBeUndefined();
    await apiFetch('/api/patients');
    expect(sentHeader()).toBe('org-z');
  });
});
