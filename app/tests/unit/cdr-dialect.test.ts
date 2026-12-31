/**
 * Translating Better's openEHR dialect to EHRbase's and back.
 *
 * The fixtures are Better 4.12.2's own answers: the EPS web template (without
 * its translations and value lists), and the golden composition as Better
 * returned it after storing it.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  aqlParameters,
  flatFromBetter,
  flatToBetter,
  impliedSuffixes,
  normaliseWebTemplate,
  type Flat,
} from '../../server/cdr-dialect';

const read = (path: string) => JSON.parse(readFileSync(resolve(__dirname, path), 'utf8'));
const template = normaliseWebTemplate(read('../fixtures/better.webtemplate.json')) as any;
const fromBetter: Flat = read('../fixtures/better.flat.json');
const golden: Flat = read('../../../fixtures/eps.example.flat.json');

const EPS = 'EPS Patient Summary';
const suffixes = impliedSuffixes(template);
const DEVICE =
  'eps_patient_summary/eps_medical_devices/medical_device_summary:0/device_details:0/medical_device';
const PROBLEM = 'eps_patient_summary/eps_problems/problem_diagnosis:0';

describe('normaliseWebTemplate', () => {
  it('gives every node the key names the forms and the validation read', () => {
    expect(template.templateId).toBe(EPS);
    const text = JSON.stringify(template);
    expect(text).toContain('"rmType"');
    expect(text).not.toMatch(/"(rm_type|node_id|localized_name|in_context)"/);
  });

  it('leaves keys alone that are data, such as languages', () => {
    expect(template.tree.localizedNames).toEqual({ en_GB: EPS });
  });

  it('does not change an EHRbase template', () => {
    const own = { templateId: 't', tree: { id: 'x', rmType: 'COMPOSITION', children: [] } };
    expect(normaliseWebTemplate(own)).toEqual(own);
  });
});

describe('reading from Better', () => {
  const flat = flatFromBetter(fromBetter, suffixes);

  it('names the fields the way the forms bind them', () => {
    expect(flat[`${DEVICE}/unique_device_identifier_udi|id`]).toBe('UDI-HIP-0987654321');
    expect(flat[`${DEVICE}/distinct_identifier|id`]).toBe('DISTINCT');
    expect(flat[`${DEVICE}/other_identifier:0|id`]).toBe('HIP-OTHER-002');
    expect(flat[`${PROBLEM}/stage:0/result|other`]).toBe('stage result other');
    expect(flat[`${PROBLEM}/clinical_evidence:0/result:0|other`]).toBe(
      'clinical evidence result other',
    );
  });

  it('returns every key EHRbase does, except housekeeping Better leaves out', () => {
    const lost = Object.keys(golden).filter((key) => !(key in flat));
    const housekeeping = /\/_guideline_id\||\/_instruction_details\|path$/;
    expect(lost.filter((key) => !housekeeping.test(key))).toEqual([]);
  });

  it('leaves plain text fields alone', () => {
    const key = `${DEVICE}/device_name`;
    expect(key in fromBetter).toBe(true);
    expect(flat[key]).toBe(fromBetter[key]);
  });
});

describe('writing to Better', () => {
  it('drops |other only where Better refuses it', () => {
    const criticality =
      'eps_patient_summary/eps_allergies/adverse_reaction_risk:0/criticality|other';
    const out = flatToBetter(
      { [`${PROBLEM}/stage:0/result|other`]: 'II', [criticality]: 'free text' },
      suffixes,
      EPS,
    );
    expect(out).toEqual({
      'ctx/template_id': EPS,
      [`${PROBLEM}/stage:0/result`]: 'II',
      [criticality]: 'free text',
    });
  });

  it('undoes what reading did, so an edit loses nothing', () => {
    const read = flatFromBetter(fromBetter, suffixes);
    const { 'ctx/template_id': _, ...written } = flatToBetter(read, suffixes, EPS);
    expect(flatFromBetter(written, suffixes)).toEqual(read);
  });
});

describe('aqlParameters', () => {
  const ehrId = '563d01cc-c769-494a-8df7-b25726dcc09c';

  it('quotes an EHR id for Better, which pastes it into the query as it is', () => {
    expect(aqlParameters('better', { ehrId })).toEqual({ ehrId: `'${ehrId}'` });
    expect(aqlParameters('ehrbase', { ehrId })).toEqual({ ehrId });
  });

  it('refuses anything else for Better: it would become part of the query', () => {
    expect(() => aqlParameters('better', { ehrId: "x' OR '1'='1" })).toThrow('Not an EHR id');
  });
});
