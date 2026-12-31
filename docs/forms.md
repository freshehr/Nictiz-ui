# Forms

Forms are hand-written on Medblocks UI ("Track B" of the evaluation). The one
form so far is for `EPS Patient Summary` and covers the four sections that
template has: Allergies, Problems, Medical Devices and History of Procedures.
Paths below are relative to `app/`.

## Templates, the registry and creating a composition

| | |
|---|---|
| **A template on the CDR** | An uploaded OPT. Compositions can be *stored* against it. |
| **A template with a form** | One with hand-written fields in `src/forms/registry.ts`. Compositions can be *entered* for it. |

Uploading an OPT does not make it fillable: someone has to build the fields,
and the registry is the single place that knows which templates have them.

- The compositions view lists **every template on the server** with the
  patient's record count. One without a form is marked `no form yet` and cannot
  be recorded against. One the patient has records under but the server no
  longer has is marked `not on server`.
- Creation is per template: each row has its own `+`, and the template id
  travels in the URL, `#/patients/:id/compositions/new?template=<templateId>`.
- The form **refuses to open** for a template with no form, one missing from
  the CDR, or a URL naming no template.

Without that gate a composition could be filled in against a foreign template,
binding EPS paths the CDR rejects at save or stores wrongly. Adding a template
means adding it to the registry.

## Authoring rules

Medblocks has ten known defects, nine of which fail silently. The compensations
all live in `src/openehr/medblocks.ts`, so their cost is visible and they cannot
be dropped by accident. When writing a form, every one of these fails silently
too:

1. Paths are **root-absolute**, built from `ROOT`. CDR keys then import verbatim.
2. Repeatable **children** need an explicit `:0`; the container path has none.
3. The tag is **`mb-repeatable-simple`**. `mb-repeatable` does not exist and
   renders an inert element.
4. Set language and territory via **`mb-form.ctx`**, never `mb-context.value`.
   Territory otherwise defaults to **`IN`** (India).
5. Bind object-valued props with `.prop=${…}`. As attributes they are
   `JSON.parse`d and throw.
6. Never put `|attr` mid-path (`fromFlat` splits on `|`). On a leaf it exports,
   but a stored value does not load: fields bound to `…|id` or `…|other` are
   filled after the import by `bindSuffixedFields`.
7. `mb-text-select` takes slotted `<mb-option>` children, **not** an `options`
   array. An array renders an empty dropdown.
8. Terminology results must **omit `text`**, or `mb-search` stores a plain
   string and discards the code.
9. Seed empty `:0` markers before import. A repeatable with no data throws
   `RangeError` and breaks every repeatable on the page.
10. Never validate with import→export alone. Unmatched keys pass through
    `deferredData` and fake a perfect round-trip.
11. `composer` is mandatory but not exported until a user touches it, so a
    `ctx` default and a visibly filled input still get `HTTP 400 Composition
    missing mandatory attribute: composer`. `ensureMandatoryContext()` adds it.
12. A control's value is on `.data`, not `.value`. For a coded `mb-search`
    `.value` stays empty, so a test asserting on it reads "nothing bound" for a
    populated field.

## Deriving the control

Take the control from the web template's `value` child, never from the field
name. `body_site` is three shapes in this one template:

| Section | FLAT key | Type | Control |
|---|---|---|---|
| Problems | `…/problem_diagnosis:0/body_site:0` | DV_CODED_TEXT, repeatable | `mb-search` in `mb-repeatable-simple` |
| Procedures | `…/procedure:0/body_site:0` | DV_TEXT, repeatable | `mb-input` in `mb-repeatable-simple` |
| Devices | `…/device_details:0/body_site` | DV_TEXT, single | bare `mb-input` |

`describeField()` in `src/openehr/webtemplate.ts` answers this from the template,
and `tests/unit/webtemplate.test.ts` guards all three.

## Mandatory fields

Every field the OPT marks `min = 1` is checked in the form before anything is
submitted. Otherwise the only check is EHRbase's: an `HTTP 422` naming an RM
path (`…/data[at0001]/items[at0002]: attribute value is mandatory`) after the
whole form has been filled in. Instead the save is refused in the browser, the
field is named in the template's own words, and the control is marked.

Nothing hardcodes the list. `mandatoryFields()` in `src/openehr/webtemplate.ts`
reads `min` from the template the CDR validates against (15 fields for
`EPS Patient Summary`). The CDR stays the authority; this is a pre-check.

The comments in that file explain four traps, each of which makes a validator
worse than none: the two web template formats (the generator's and the one
EHRbase serves), CHOICE alternatives that are each `min = 1`, structure
segments that FLAT keys leave out, and `min = 1` inside a repeatable, which
only counts once the user has started that entry.

In `src/views/composition-form.ts`, the marks are stamped on the DOM (with
`required` set alongside), validation re-runs on every `mb-input`, and only the
mounted branch of a section (entries, excluded or no information) is checked.
The comments there say why.
