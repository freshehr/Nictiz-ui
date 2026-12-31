/**
 * Reading Unio's answer. What matters is that a gap is never mistaken for
 * "nothing there", and that no composition is attributed to the wrong organisation.
 */

import { describe, expect, it } from 'vitest';

import { organisationsFrom } from '../../server/organisation';
import { bsnOf, regionFrom, unioBaseFrom } from '../../server/region';

const ORGS = organisationsFrom({ BETTER: '1' });
const COLUMNS = ['uid', 'name', 'start_time', 'template_id', 'composer', 'ehr_id'].map((name) => ({
  name,
}));

/** As Unio 1.7.0 answers, reduced to what is read. */
function answer(endpoints: object[], rows: [string, string, string][] = []) {
  return {
    columns: COLUMNS,
    rows: rows.map(([uid, start]) => [uid, 'EPS', start, 'T', 'Someone', 'ehr']),
    meta: { federation: { endpoints, row_endpoints: rows.map(([, , endpoint]) => [endpoint]) } },
  };
}
const node = (id: string, status = 'active', extra = {}) => ({ id, node_id: id, status, ...extra });

describe('regionFrom', () => {
  it('attributes every composition to its organisation, newest first', () => {
    const { compositions, sources } = regionFrom(
      answer(
        [node('ehrbase2'), node('better'), node('ehrbase')],
        [
          // Later on the clock, but an hour and a half earlier in time.
          ['b::better', '2026-12-03T14:30:00+02:00', 'better'],
          ['a::ehrbase', '2026-12-03T14:00:00Z', 'ehrbase'],
        ],
      ),
      ORGS,
    );
    expect(compositions.map((c) => [c.uid, c.organisation, c.organisationName])).toEqual([
      ['a::ehrbase', 'org-a', 'Organisation A'],
      ['b::better', 'org-c', 'Organisation C'],
    ]);
    expect(sources.map((s) => [s.organisation, s.community, s.status, s.count])).toEqual([
      ['org-a', 1, 'answered', 1],
      ['org-b', 1, 'answered', 0],
      ['org-c', 2, 'answered', 1],
    ]);
  });

  it('tells "not registered there" from "no answer"', () => {
    const { sources } = regionFrom(
      answer([
        node('ehrbase', 'not-resolved'),
        node('ehrbase2', 'time-out', { error: 'too slow' }),
        node('better', 'some-later-status'),
      ]),
      ORGS,
    );
    expect(sources.map((s) => [s.status, s.detail])).toEqual([
      ['unknown', undefined],
      ['silent', 'too slow'],
      ['silent', 'some-later-status'],
    ]);
  });

  it('reports an organisation that Unio leaves out as a gap', () => {
    const { sources } = regionFrom(answer([node('ehrbase'), node('better')]), ORGS);
    expect(sources[1]).toMatchObject({ organisation: 'org-b', status: 'silent' });
  });

  it('keeps an organisation this app does not work as, under the name Unio has', () => {
    const { compositions } = regionFrom(
      answer([node('elsewhere', 'active', { organisation: 'Hospital X' })], [['x', '', 'elsewhere']]),
      ORGS,
    );
    expect(compositions[0]).toMatchObject({ organisationName: 'Hospital X' });
    expect(compositions[0].organisation).toBeUndefined();
  });

  it('refuses an answer that does not say where data is from', () => {
    expect(() => regionFrom({ columns: COLUMNS, rows: [] }, ORGS)).toThrow('which CDRs');
    expect(() => regionFrom(answer([node('ehrbase')], [['x', '', 'other']]), ORGS)).toThrow(
      'without saying where',
    );
  });
});

describe('bsnOf', () => {
  it('takes the BSN, not the EHR id HAPI puts next to it', () => {
    const ehr = { system: 'http://openehr.org/NamingSystem/ehr-id', value: 'uuid' };
    const bsn = { system: 'http://fhir.nl/fhir/NamingSystem/bsn', value: '999900127' };
    expect(bsnOf({ identifier: [ehr, bsn] })).toBe('999900127');
    expect(bsnOf({ identifier: [ehr] })).toBeNull();
    expect(bsnOf({})).toBeNull();
  });
});

describe('unioBaseFrom', () => {
  it('follows the switches of the local stack, and is never guessed for a deployment', () => {
    const base = (env: Record<string, string>) => unioBaseFrom(env, organisationsFrom(env));
    expect(base({})).toBe('');
    expect(base({ FEDERATION: '1' })).toBe('https://localhost/unio/v1');
    expect(base({ FEDERATION: '1', UNIO_BASE: 'http://unio:8080/v1/' })).toBe('http://unio:8080/v1');
    const list = JSON.stringify(ORGS);
    expect(base({ ORGANISATIONS: list })).toBe('');
    expect(organisationsFrom({ ORGANISATIONS: list })[0].cdr.unioNode).toBe('ehrbase');
  });
});
