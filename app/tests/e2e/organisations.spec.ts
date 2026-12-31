/**
 * End-to-end: working as one organisation or another.
 *
 * Needs the stack with FEDERATION=1 or BETTER=1, and the dev server started with
 * the same switch. Organisations that aren't there are skipped, and reported as
 * such. Every test makes its own patients and removes them.
 */

import { test, expect, type Page } from '@playwright/test';

const TEMPLATE = 'EPS Patient Summary';
const SWITCHER = '[data-testid=organisation-switcher]';

interface Org {
  id: string;
  name: string;
  cdr: string;
}

async function organisations(page: Page): Promise<Org[]> {
  return (await (await page.request.get('/api/organisations')).json()).organisations;
}

/** Skips the test unless the BFF has these organisations. */
async function needs(page: Page, ...ids: string[]): Promise<void> {
  const known = (await organisations(page)).map((o) => o.id);
  const missing = ids.filter((id) => !known.includes(id));
  test.skip(missing.length > 0, `not running here: ${missing.join(', ')}`);
}

/** A request to the BFF as one organisation. */
async function api(page: Page, org: string, path: string, init: { method?: string; data?: unknown } = {}) {
  const res = await page.request.fetch(path, { ...init, headers: { 'X-Organisation': org } });
  const text = await res.text();
  return { status: res.status(), body: text ? JSON.parse(text) : null };
}

const uniqueBsn = () => `9${String(Date.now()).slice(-8)}`;

/** Opens the patient list of an organisation, through the switcher. */
async function workAs(page: Page, org: string): Promise<void> {
  await page.goto('/#/patients');
  await expect(page.locator(SWITCHER)).toBeVisible({ timeout: 15_000 });
  await page.locator(SWITCHER).selectOption(org);
  await expect(page.locator(SWITCHER)).toHaveValue(org);
  await expect(page.locator('.patient-card, .empty').first()).toBeVisible({ timeout: 15_000 });
}

const currentPatient = (page: Page) => page.url().match(/#\/patients\/([^/?]+)/)?.[1] ?? '';

/** Fills in and submits the new-patient form; answers with the new patient's id. */
async function createPatient(page: Page, surname: string, bsn: string): Promise<string> {
  await page.locator('[data-testid=new-patient]').click();
  await page.locator('[data-testid=np-firstName]').fill('Test');
  await page.locator('[data-testid=np-lastName]').fill(surname);
  await page.locator('[data-testid=np-birthDate]').fill('1970-02-03');
  await page.selectOption('[data-testid=np-gender]', 'female');
  await page.locator('[data-testid=np-bsn]').fill(bsn);
  await page.locator('[data-testid=np-save]').click();
  await expect(page).toHaveURL(/#\/patients\/[^/]+\/compositions/, { timeout: 20_000 });
  return currentPatient(page);
}

/** Stores the golden composition, the one with every field filled in. */
async function storeGolden(page: Page, org: string, ehrId: string): Promise<string> {
  const golden = (await api(page, org, '/api/golden')).body;
  const stored = await api(
    page,
    org,
    `/api/ehr/${ehrId}/composition?templateId=${encodeURIComponent(TEMPLATE)}`,
    { method: 'POST', data: { ...golden, 'eps_patient_summary/territory|code': 'NL' } },
  );
  expect(stored.status, JSON.stringify(stored.body).slice(0, 500)).toBe(201);
  return stored.body['eps_patient_summary/_uid'];
}

for (const org of ['org-a', 'org-b', 'org-c']) {
  test(`@stack ${org}: patient, composition, edit and summary stay at that organisation`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await needs(page, org);
    const all = await organisations(page);

    await workAs(page, org);
    const surname = `Org${Date.now()}`;
    const patientId = await createPatient(page, surname, uniqueBsn());

    // The default organisation keeps the URLs it always had.
    if (org === all[0].id) expect(page.url()).not.toContain('org=');
    else expect(page.url()).toContain(`org=${org}`);

    const { ehrId } = (await api(page, org, `/api/patients/${patientId}/ehr`)).body;
    const uid = await storeGolden(page, org, ehrId);
    const read = async (version: string) =>
      (await api(page, org, `/api/ehr/${ehrId}/composition/${encodeURIComponent(version)}`)).body;
    const before = await read(uid);

    // A reload is how a shared link arrives: only the URL says which organisation.
    await page.reload();
    await expect(page.locator(SWITCHER)).toHaveValue(org);
    await page.locator('button', { has: page.locator('.when') }).first().click();
    await expect(page.locator('[data-testid=form-status]')).toContainText('Loaded', {
      timeout: 30_000,
    });

    // The fields Better names differently, and whose own path has a suffix.
    const shown = await page.evaluate(() => {
      const data = (document.querySelector('mb-form') as any).data as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(data).filter(([k]) => /_udi\||distinct_identifier\||result(:0)?\|/.test(k)),
      );
    });
    expect(Object.values(shown).sort()).toEqual([
      'DISTINCT',
      'UDI-HIP-0987654321',
      'clinical evidence result other',
      'stage result other',
    ]);

    // A correction in one of them has to win over the value that was stored.
    const udi = Object.keys(shown).find((k) => k.includes('_udi|'))!;
    await page
      .locator('mb-input')
      .and(page.locator('[data-testid$="/udi"]'))
      .locator('input')
      .fill('UDI-CORRECTED');
    shown[udi] = 'UDI-CORRECTED';

    await page.locator('[data-testid=form-save]').click();
    await expect(page.locator('[data-testid=pipeline]')).toContainText(
      all.find((o) => o.id === org)!.cdr,
    );
    await page.locator('[data-testid=pipeline-cta]').click({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/summary\?.*bundle=[\w-]+/, { timeout: 15_000 });
    await expect(page.locator('[data-testid=eps-resource-AllergyIntolerance]').first()).toBeVisible({
      timeout: 15_000,
    });

    // The correction is stored, and nothing else has changed or gone.
    const list = (await api(page, org, `/api/ehr/${ehrId}/compositions`)).body.compositions;
    expect(list).toHaveLength(1);
    expect(list[0].uid).toMatch(/::2$/);
    const after = await read(list[0].uid);
    const device = 'eps_patient_summary/eps_medical_devices/medical_device_summary:0';
    const { 'eps_patient_summary/_uid': _a, ...expected } = {
      ...before,
      [udi]: 'UDI-CORRECTED',
      // Set on every save, whatever it was: see `ensureDeviceStatus`.
      [`${device}/status|code`]: 'at0004',
      [`${device}/status|value`]: 'Current',
    };
    const { 'eps_patient_summary/_uid': _b, ...actual } = after;
    expect(actual).toEqual(expected);

    // The other organisations have neither the patient nor the composition.
    for (const other of all.filter((o) => o.id !== org)) {
      expect((await api(page, other.id, `/api/patients/${patientId}`)).status).toBe(404);
      const lookup = await api(page, other.id, `/api/patients/${patientId}/ehr`);
      expect(lookup).toMatchObject({ status: 404, body: { code: 'no-patient' } });
      const found = await api(page, other.id, `/api/ehr/${ehrId}/compositions`);
      expect(found.body.compositions ?? []).toEqual([]);
      const byName = await api(page, other.id, `/api/patients?name=${surname}`);
      expect(byName.body.entry ?? []).toEqual([]);
    }

    const deleted = await api(page, org, `/api/patients/${patientId}`, { method: 'DELETE' });
    expect(deleted.body).toMatchObject({
      compositions: { found: 1, deleted: 1 },
      bundles: { found: 1, deleted: 1 },
      patient: { deleted: true },
    });
  });
}

test('@stack registers a patient at a second organisation, with a record of its own', async ({
  page,
}) => {
  await needs(page, 'org-a', 'org-b');
  await workAs(page, 'org-a');
  const bsn = uniqueBsn();
  const surname = `Twice${bsn}`;
  const atA = await createPatient(page, surname, bsn);

  // Switching with the patient open leads to their registration here.
  await page.locator(SWITCHER).selectOption('org-b');
  const candidate = page.locator('[data-testid=candidate]');
  await expect(candidate).toContainText("isn't registered at Organisation B yet");
  await page.locator('[data-testid=candidate-register]').click();

  await expect(page.locator('[data-testid=np-firstName]')).toHaveValue('Test');
  await expect(page.locator('[data-testid=np-lastName]')).toHaveValue(surname);
  await expect(page.locator('[data-testid=np-birthDate]')).toHaveValue('1970-02-03');
  await expect(page.locator('[data-testid=np-gender]')).toHaveValue('female');
  await expect(page.locator('[data-testid=np-bsn]')).toHaveValue(bsn);
  await page.locator('[data-testid=np-save]').click();
  await expect(page).toHaveURL(/#\/patients\/[^/]+\/compositions\?org=org-b/, { timeout: 20_000 });

  const atB = currentPatient(page);
  expect(atB).not.toBe(atA);
  const ehrA = (await api(page, 'org-a', `/api/patients/${atA}/ehr`)).body.ehrId;
  const ehrB = (await api(page, 'org-b', `/api/patients/${atB}/ehr`)).body.ehrId;
  expect(ehrA).toBeTruthy();
  expect(ehrB).toBeTruthy();
  expect(ehrB).not.toBe(ehrA);

  // Back at A they are found, not offered for registration again.
  await page.locator(SWITCHER).selectOption('org-a');
  await expect(candidate).toContainText('is also registered at Organisation A');
  await page.locator('[data-testid=candidate-open]').click();
  await expect(page).toHaveURL(new RegExp(`#/patients/${atA}/compositions$`));

  // Deleting one registration leaves the other.
  expect((await api(page, 'org-b', `/api/patients/${atB}`, { method: 'DELETE' })).status).toBe(200);
  expect((await api(page, 'org-a', `/api/patients/${atA}/ehr`)).body.ehrId).toBe(ehrA);
  await api(page, 'org-a', `/api/patients/${atA}`, { method: 'DELETE' });
});

test('@stack the same BSN twice at one organisation: both keep the record', async ({ page }) => {
  await needs(page, 'org-a');
  await workAs(page, 'org-a');
  const bsn = uniqueBsn();
  const first = await createPatient(page, `First${bsn}`, bsn);
  await page.goto('/#/patients');
  const second = await createPatient(page, `Second${bsn}`, bsn);

  const ehrOf = async (id: string) =>
    (await api(page, 'org-a', `/api/patients/${id}/ehr`)).body.ehrId;
  const ehrId = await ehrOf(first);
  expect(ehrId).toBeTruthy();
  expect(await ehrOf(second)).toBe(ehrId);
  await storeGolden(page, 'org-a', ehrId);

  const deleted = await api(page, 'org-a', `/api/patients/${second}`, { method: 'DELETE' });
  expect(deleted.body).toMatchObject({ sharedWith: [first], compositions: { found: 0 } });
  const kept = await api(page, 'org-a', `/api/ehr/${await ehrOf(first)}/compositions`);
  expect(kept.body.compositions).toHaveLength(1);

  // The last one to have the EHR takes the record with them.
  const last = await api(page, 'org-a', `/api/patients/${first}`, { method: 'DELETE' });
  expect(last.body).toMatchObject({ sharedWith: [], compositions: { found: 1, deleted: 1 } });
});

test('@stack asks before leaving an open form, and stays when declined', async ({ page }) => {
  await needs(page, 'org-a', 'org-b');
  await workAs(page, 'org-b');
  await page.locator('.patient-card').first().click();
  await page.locator('[data-testid^="new-"]').first().click();
  await expect(page.locator('mb-form')).toBeAttached({ timeout: 15_000 });
  const url = page.url();

  page.once('dialog', (d) => d.dismiss());
  await page.locator(SWITCHER).selectOption('org-a');
  expect(page.url()).toBe(url);
  await expect(page.locator(SWITCHER)).toHaveValue('org-b');

  page.once('dialog', (d) => d.accept());
  await page.locator(SWITCHER).selectOption('org-a');
  await expect(page).toHaveURL(/#\/patients$/);
  await expect(page.locator(SWITCHER)).toHaveValue('org-a');
});

test('@stack going back during a save leaves the switcher usable', async ({ page }) => {
  await needs(page, 'org-a', 'org-b');
  await workAs(page, 'org-a');
  const patientId = await createPatient(page, `Back${Date.now()}`, uniqueBsn());
  const { ehrId } = (await api(page, 'org-a', `/api/patients/${patientId}/ehr`)).body;
  await storeGolden(page, 'org-a', ehrId);
  await page.reload();
  await page.locator('button', { has: page.locator('.when') }).first().click();
  await expect(page.locator('[data-testid=form-status]')).toContainText('Loaded', {
    timeout: 30_000,
  });

  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/ehr/*/composition/**', async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.continue();
  });
  await page.locator('[data-testid=form-save]').click();
  await expect(page.locator(SWITCHER)).toBeDisabled();

  await page.goBack();
  await expect(page.locator(SWITCHER)).toBeEnabled();
  await page.locator(SWITCHER).selectOption('org-b');
  await expect(page).toHaveURL(/org=org-b/);

  // The rest of the save still goes to the organisation it started at.
  const stored = page.waitForRequest((r) => r.url().includes('/api/fhir/Bundle') && r.method() === 'POST');
  release();
  expect((await stored).headers()['x-organisation']).toBe('org-a');
  await (await stored).response();

  const deleted = await api(page, 'org-a', `/api/patients/${patientId}`, { method: 'DELETE' });
  expect(deleted.body).toMatchObject({ compositions: { deleted: 1 }, bundles: { deleted: 1 } });
});

test('@stack an unknown organisation shows an error, not the default one', async ({ page }) => {
  await needs(page, 'org-a', 'org-b');
  await page.goto('/#/patients?org=org-z');
  await expect(page.locator('[data-testid=unknown-organisation]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.patient-card')).toHaveCount(0);

  const res = await api(page, 'org-z', '/api/patients');
  expect(res.status).toBe(400);
});

test('@stack an organisation whose openEHR server is down cannot be chosen', async ({ page }) => {
  await needs(page, 'org-a', 'org-b');
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    const health = await response.json();
    for (const o of health.organisations) if (o.id === 'org-b') o.openehr = 'down';
    await route.fulfill({ response, json: health });
  });
  await page.goto('/#/patients');

  const option = page.locator(`${SWITCHER} option[value=org-b]`);
  await expect(option).toBeDisabled({ timeout: 15_000 });
  await expect(option).toContainText('not reachable');
  await expect(page.locator(`${SWITCHER} option[value=org-a]`)).toBeEnabled();
});

/** Skips the test on a stack whose BFF has no Unio. */
async function needsRegion(page: Page): Promise<void> {
  const { region } = await (await page.request.get('/api/organisations')).json();
  test.skip(!region, 'no Unio here');
}

test('@stack the region shows compositions of every organisation, others read-only', async ({
  page,
}) => {
  await needs(page, 'org-a', 'org-c');
  await needsRegion(page);
  const bsn = uniqueBsn();
  const made: Record<string, { patientId: string; ehrId: string; uid: string }> = {};
  for (const org of ['org-a', 'org-c']) {
    await workAs(page, org);
    const patientId = await createPatient(page, `Region${bsn}`, bsn);
    const { ehrId } = (await api(page, org, `/api/patients/${patientId}/ehr`)).body;
    made[org] = { patientId, ehrId, uid: await storeGolden(page, org, ehrId) };
  }
  const row = (org: string) =>
    page.locator(`[data-testid="region-item-${made[org].uid.split('::')[0]}"]`);

  await page.goto(`/#/patients/${made['org-a'].patientId}/compositions`);
  await page.locator('[data-testid=tab-region]').click();
  await expect(row('org-a')).toContainText('Organisation A', { timeout: 20_000 });
  await expect(row('org-c')).toContainText('Organisation C');
  await expect(page.locator('.region-item')).toHaveCount(2);
  await expect(page.locator('[data-testid=region-source-org-b]')).toContainText(
    'not registered there',
  );
  await expect(page.locator('[data-testid=region-incomplete]')).toHaveCount(0);

  // C's opens as a summary that says whose it is, also after a reload.
  await row('org-c').click();
  const origin = page.locator('[data-testid=summary-origin]');
  await expect(origin).toContainText('Organisation C', { timeout: 20_000 });
  await expect(page.locator('[data-testid=eps-resource-AllergyIntolerance]').first()).toBeVisible();
  await page.reload();
  await expect(origin).toContainText('Organisation C', { timeout: 20_000 });
  await expect(page.locator(SWITCHER)).toHaveValue('org-a');

  // Looking stored nothing at A.
  const bundles = await api(page, 'org-a', `/api/patients/${made['org-a'].patientId}/bundles`);
  expect(bundles.body.bundles).toEqual([]);

  // The own one opens in the form.
  await page.locator('[data-testid=summary-back]').click();
  await row('org-a').click();
  await expect(page.locator('[data-testid=form-status]')).toContainText('Loaded', {
    timeout: 30_000,
  });

  // A composition of somebody else isn't shown as this patient's.
  const [someoneElse] = (await api(page, 'org-a', '/api/patients')).body.entry
    .map((e: any) => e.resource.id)
    .filter((id: string) => id !== made['org-a'].patientId);
  const wrong = `/api/patients/${someoneElse}/region/${encodeURIComponent(made['org-c'].uid)}`;
  expect((await api(page, 'org-a', wrong)).status).toBe(404);

  for (const [org, { patientId }] of Object.entries(made)) {
    await api(page, org, `/api/patients/${patientId}`, { method: 'DELETE' });
  }
});

test('@stack the region says so when an organisation does not answer', async ({ page }) => {
  await needs(page, 'org-a', 'org-b');
  await needsRegion(page);
  await page.route('**/api/patients/*/region', async (route) => {
    const response = await route.fetch();
    const region = await response.json();
    for (const s of region.sources) if (s.organisation === 'org-b') s.status = 'silent';
    await route.fulfill({ response, json: region });
  });
  await workAs(page, 'org-a');
  await page.locator('.patient-card').first().click();
  await page.locator('[data-testid=tab-region]').click();
  const warning = page.locator('[data-testid=region-incomplete]');
  await expect(warning).toContainText('incomplete', { timeout: 20_000 });
  await expect(warning).toContainText('Organisation B');
});
