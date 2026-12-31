/**
 * Adoption of the EHR that the stack's HAPI PatientInterceptor provisions.
 *
 * Every Patient POSTed to HAPI triggers `com.syntaric.hapi.PatientInterceptor`
 * (baked into the hapi-openfhir image), which creates an EHR in EHRbase and
 * writes its id back onto the Patient as an identifier. That EHR is the one
 * the openFHIR pipeline stores compositions into, so it is the canonical one —
 * the BFF must ADOPT it rather than create its own, or every patient ends up
 * with two EHRs and clinical data split across them (measured live before this
 * module existed).
 *
 * The interceptor's EHR is created with an empty body — no `external_ref` — so
 * adoption means rewriting its EHR_STATUS to carry the subject reference that
 * makes `GET /ehr?subject_id=…&subject_namespace=…` resolve. The pure halves
 * of that live here; the HTTP halves stay in index.ts.
 */

/**
 * Matched by suffix, not equality: the interceptor source writes
 * `http://openehr.org/NamingSystem/ehr-id`, but the JAR deployed in the stack
 * emits a malformed `http://https://openehr.org/NamingSystem/ehr-id`. Both
 * must resolve until the HAPI image is rebuilt, and the suffix is the part
 * that identifies the naming system either way.
 */
const EHR_ID_SYSTEM_SUFFIX = 'openehr.org/NamingSystem/ehr-id';

/** An EHR id as HAPI records it on a Patient. */
export interface EhrIdentifier {
  system: string;
  ehrId: string;
  /** The CDR the EHR is in, by its id in the stack's `cdrs.yml`. */
  cdrId?: string;
}

/** Every EHR id on a Patient. One per CDR the interceptor used. */
export function ehrIdentifiers(patient: unknown): EhrIdentifier[] {
  const identifiers = (patient as { identifier?: unknown })?.identifier;
  if (!Array.isArray(identifiers)) return [];

  return identifiers.flatMap((id): EhrIdentifier[] => {
    const system = typeof id?.system === 'string' ? id.system : '';
    const value = typeof id?.value === 'string' ? id.value : '';
    if (!value || !system.endsWith(EHR_ID_SYSTEM_SUFFIX)) return [];
    const display = id?.assigner?.display;
    return [{ system, ehrId: value, cdrId: typeof display === 'string' ? display : undefined }];
  });
}

/**
 * The EHR a Patient has in one CDR, or null when it names none there.
 *
 * Null is what a stack without the interceptor produces, and what tells the
 * caller to provision an EHR itself. An id without an assigner comes from
 * before HAPI knew more than one CDR, so it belongs to the stack's own
 * (`local`). Without a `cdrId` there is only one CDR and the first id is it.
 */
export function interceptorEhr(patient: unknown, cdrId?: string): EhrIdentifier | null {
  const all = ehrIdentifiers(patient);
  if (!cdrId) return all[0] ?? null;
  return all.find((e) => (e.cdrId ?? 'local') === cdrId) ?? null;
}

/**
 * True when an EHR already names a different Patient as its subject.
 *
 * Two Patients share an EHR when the same BSN is registered twice: the patient
 * index knows one person and gives both the EHR it has. Making the second one
 * the subject would take the EHR away from the first in every lookup by
 * subject, so the caller leaves it alone; the second finds it by the id on the
 * Patient.
 */
export function namesAnotherPatient(status: unknown, patientId: string, namespace: string): boolean {
  const ref = (status as any)?.subject?.external_ref;
  const subject = ref?.id?.value;
  return typeof subject === 'string' && ref?.namespace === namespace && subject !== patientId;
}

/**
 * An existing EHR_STATUS rewritten to point at a patient.
 *
 * Returns the PUT body and the version uid to send as `If-Match`, or null when
 * the status carries no uid — without one the optimistic-locking PUT cannot be
 * made, and guessing a version would be worse than failing.
 *
 * The uid is STRIPPED from the body: `If-Match` is what carries the version in
 * an EHR_STATUS PUT, and a body uid naming the previous version is a seam for
 * the CDR to reject. Everything else (name, is_queryable, other_details, …) is
 * preserved as the interceptor created it — only `subject` is replaced.
 */
export function adoptedEhrStatus(
  status: unknown,
  subject: Record<string, unknown>,
): { body: Record<string, unknown>; versionUid: string } | null {
  const current = status as { uid?: { value?: unknown } } | null;
  const versionUid = typeof current?.uid?.value === 'string' ? current.uid.value : '';
  if (!versionUid) return null;

  const { uid: _uid, ...rest } = current as Record<string, unknown>;
  return { body: { ...rest, subject }, versionUid };
}
