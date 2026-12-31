# Data model

Patients live in FHIR; records live in openEHR. **New patient** creates both in
one call: the FHIR Patient first, then an EHR. EHRbase generates the EHR id.
Name and date of birth are required. BSN is optional (an unidentified or foreign
patient has none) and checked for shape only: nine digits, no elfproef, because
the checksum would reject the reserved `999…` range the seed uses.

## The link between a Patient and an EHR

The EHR's subject reference, stamped at creation:

```ts
subject: {
  _type: 'PARTY_SELF',
  external_ref: {
    _type: 'PARTY_REF', namespace: 'fhir', type: 'PERSON',
    id: { _type: 'GENERIC_ID', value: fhirPatientId, scheme: 'FHIR' },
  },
}
```

That is what makes `GET /ehr?subject_id=…&subject_namespace=fhir` resolve. An
EHR without it is valid but unreachable from any patient.

HAPI also writes the EHR id on the Patient. The BFF uses that one when no
subject names the Patient: two Patients with the same BSN at one organisation
share an EHR, and its subject can name only the first.

## More than one organisation

Each organisation has its own patients (a tenant in HAPI) and its own CDR.
Patients, EHRs, compositions, templates and counts all come from and go to the
one you work as. Switching with a patient open looks for the same BSN at the
other organisation. If nobody there has it, you can register the person: a
second FHIR Patient with an EHR of its own. Nothing is copied.

The region tab lists a patient's compositions at every organisation. The BFF
asks Unio by BSN; Unio finds the EHRs through Idem and queries the CDRs. Your
own compositions open in the form. Those of others open as a read-only patient
summary, read through Unio, mapped by openFHIR and stored nowhere. If an
organisation doesn't answer, the page says the list is incomplete.

## Deleting a patient

Removes the patient's compositions, their stored FHIR Bundles and the FHIR
Patient, the Patient **last**, so a failure part-way leaves something the user
can still find and retry. Nothing spans EHRbase and HAPI, so it is not
transactional, and `DELETE /api/patients/:id` reports what it removed:

```jsonc
{ "patientId": "42", "ehrId": "…",
  "compositions": { "found": 2, "deleted": 2, "failed": [] },
  "bundles":      { "found": 1, "deleted": 1, "failed": [] },
  "patient":      { "deleted": true } }
```

**A partial failure is a `200` with a populated `failed[]`.** Read that array;
a resolved call is not total success. If another Patient at the organisation
uses the same EHR, the compositions stay and the report says so in
`sharedWith`. Other organisations are not touched.
`GET /api/patients/:id/deletion-preview` returns the same counts up front, for
the confirmation dialog.

**Bundles are found by `Bundle.identifier`.** openFHIR emits no patient
reference (`Composition.subject` is null, no Patient resource), so the BFF
stamps the patient id on the Bundle as it is stored (`?patientId=` on
`POST /api/fhir/Bundle`). That overwrites openFHIR's per-document UUID.
Accepted: nothing here reads the UUID, and an unattributable Bundle cannot be
cleaned up at all.

What deletion leaves behind, none of it shown in the UI:

- **The EHR itself**, empty. `DELETE /ehr/{id}` is `405` on this CDR and the
  admin API is `403` with the BFF's credentials.
- **Composition history.** openEHR appends a deleted version; the CDR keeps
  every version.
- **Bundles stored before the identifier was stamped.** They name no patient.
  Clear them with HAPI's `$expunge` if demo data needs a reset.
- **The patient's entry in Idem**, the stack's patient index. HAPI doesn't
  report deletions to it.

## Two HAPI quirks

Both contradict its CapabilityStatement, and the BFF works around both:

- It advertises `conditionalDelete: multiple` on Bundle but answers a
  conditional delete matching more than one resource with `412 HAPI-0962`.
  Bundles are resolved to ids and deleted one by one.
- `_summary=count` serves a cached count that survives a delete, and
  `_elements=id` returns a searchset with no `entry` array. Those queries
  carry `Cache-Control: no-cache`, and the id search reads full resources.
