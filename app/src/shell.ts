/**
 * `<eps-app>` — sidebar navigation and the view router.
 *
 * Routing is hash-based with no router dependency: the URL is the single source
 * of truth for which view is showing and which patient/composition is in
 * context, so a reload or a shared link lands in the same place.
 *
 *   #/dashboard
 *   #/patients
 *   #/patients/:patientId/compositions
 *   #/patients/:patientId/compositions/new?template=…
 *   #/patients/:patientId/compositions/:uid
 *   #/patients/:patientId/compositions/:uid/summary?bundle=…
 *   #/patients/:patientId/bundles/:bundleId
 *   #/patients/:patientId/region
 *   #/patients/:patientId/region/:uid
 *   #/settings
 *
 * Each can carry `?org=…`, the organisation the EMR works as; without it that is
 * the default one. See `openehr/organisation.ts`.
 *
 * LIGHT DOM (see `createRenderRoot`) is mandatory throughout this app: inside a
 * Lit 3 shadow root, `mb-form`'s slot traversal cannot see its children. The
 * consequence is that `static styles` is silently dropped, so all CSS lives in
 * `src/styles/*.css`, scoped by tag name.
 */

import { LitElement, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import './views/dashboard';
import './views/patients';
import './views/compositions';
import './views/region';
import './views/composition-form';
import './views/settings';
import './views/patient-header';
import './views/patient-summary';
import './views/confirm-dialog';
import './views/organisation-bar';

import { getHealth, type HealthStatus } from './openehr/client';
import {
  getPatient,
  deletePatient,
  getDeletionPreview,
  type DeletionPreview,
} from './fhir/client';
import { currentUser, isAuthenticated, logout } from './auth/session';
import {
  cdrName,
  listOrganisations,
  normaliseOrganisation,
  organisationInfo,
  setActiveOrganisation,
  withOrganisation,
} from './openehr/organisation';
import { sharedRecordNote, type PatientView } from './fhir/patient';
import type { Candidate } from './views/patients';

export interface Route {
  view: 'dashboard' | 'patients' | 'compositions' | 'region' | 'form' | 'summary' | 'settings';
  patientId?: string;
  /** Composition uid, or 'new' for a blank form. */
  uid?: string;
  templateId?: string;
  /**
   * The stored Bundle's id, on the summary route only.
   *
   * Only the ID travels in the URL — the Bundle itself is re-read from the FHIR
   * server. That is what makes a reload, a deep link and the back button all
   * work without any client-side store to keep in sync.
   */
  bundleId?: string;
  /** A composition read through Unio, on the summary route only. */
  regionUid?: string;
  /** Undefined for the default organisation. */
  organisation?: string;
}

/** Parses a location hash into a route. Unknown hashes fall back to Dashboard. */
export function parseRoute(hash: string): Route {
  const [path, queryString] = hash.replace(/^#\/?/, '').split('?');
  const organisation = new URLSearchParams(queryString ?? '').get('org') ?? undefined;
  return { ...parseView(path, queryString), organisation };
}

function parseView(path: string, queryString: string | undefined): Route {
  const segments = path.split('/').filter(Boolean);
  const query = new URLSearchParams(queryString ?? '');
  const templateId = query.get('template') ?? undefined;

  if (segments[0] === 'patients') {
    const patientId = segments[1];
    if (!patientId) return { view: 'patients' };
    if (segments[2] === 'compositions') {
      const uid = segments[3];
      if (!uid) return { view: 'compositions', patientId };

      // `…/compositions/:uid/summary` — the mapped Patient Summary for that
      // composition. Checked before the form so a uid of 'summary' cannot be
      // confused for one: the segment only means the summary in position 4.
      if (segments[4] === 'summary') {
        return {
          view: 'summary',
          patientId,
          uid: decodeURIComponent(uid),
          templateId,
          bundleId: query.get('bundle') ?? undefined,
        };
      }

      return { view: 'form', patientId, uid: decodeURIComponent(uid), templateId };
    }

    // `…/region` — the patient's compositions at every organisation. With a uid,
    // one of them, in the summary view.
    if (segments[2] === 'region') {
      return segments[3]
        ? { view: 'summary', patientId, regionUid: decodeURIComponent(segments[3]) }
        : { view: 'region', patientId };
    }

    // `…/bundles/:bundleId` — a stored Bundle opened from the list, not from a
    // just-saved composition. Same summary view; `uid` stays undefined, which
    // is what flips its back button to the compositions list.
    if (segments[2] === 'bundles' && segments[3]) {
      return { view: 'summary', patientId, bundleId: decodeURIComponent(segments[3]) };
    }

    return { view: 'compositions', patientId };
  }

  if (segments[0] === 'settings') return { view: 'settings' };
  return { view: 'dashboard' };
}

/** Goes to a view of the organisation the EMR is working as. */
export function navigate(hash: string): void {
  window.location.hash = withOrganisation(hash);
}

@customElement('eps-app')
export class EpsApp extends LitElement {
  /** Light DOM — see the class comment (mb-form slotting). */
  createRenderRoot() {
    return this;
  }

  @state() private route: Route = { view: 'dashboard' };
  @state() private health?: HealthStatus;
  /** The patient named by the route, resolved once and passed down. */
  @state() private patient?: PatientView;

  /** The organisation the page is for; `''` is the default. */
  @state() private organisation = '';
  /** Per organisation, whether its openEHR server answers. Kept across switches. */
  @state() private cdrStatus: Record<string, string> = {};
  /** A form is being saved, so the organisation can't change now. */
  @state() private saving = false;
  /**
   * The patient that was open when the user switched, whom the patient list then
   * offers to open or register at the new organisation.
   */
  @state() private candidate?: Candidate;
  /** Becomes `candidate` when the switch arrives, not before: until then the
      page still shows the old organisation. */
  private nextCandidate?: Candidate;

  /** Set while the header's delete is being confirmed. */
  @state() private confirmingDelete = false;
  @state() private deleting = false;
  @state() private deletePreview?: DeletionPreview;
  @state() private deleteError = '';

  private onHashChange = () => this.applyRoute();

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('hashchange', this.onHashChange);
    if (!window.location.hash) window.location.hash = '#/dashboard';
    this.organisation = normaliseOrganisation(parseRoute(window.location.hash).organisation);
    setActiveOrganisation(this.organisation);
    this.applyRoute();
    void this.refreshHealth();
  }

  disconnectedCallback(): void {
    window.removeEventListener('hashchange', this.onHashChange);
    super.disconnectedCallback();
  }

  private async refreshHealth(): Promise<void> {
    const organisation = this.organisation;
    try {
      const health = await getHealth();
      if (organisation !== this.organisation) return;
      this.health = health;
      this.cdrStatus = Object.fromEntries(
        (health.organisations ?? []).map((o) => [o.id, o.openehr]),
      );
    } catch {
      if (organisation !== this.organisation) return;
      this.health = {
        openehr: 'unreachable',
        fhir: 'unreachable',
        openfhir: 'unreachable',
        hades: 'unreachable',
        templates: [],
      };
    }
  }

  /**
   * Re-resolves the patient only when the id actually changes — navigating
   * between a patient's compositions and one of their forms must not re-fetch
   * (and must not blank the header mid-navigation).
   */
  private async applyRoute(): Promise<void> {
    const route = parseRoute(window.location.hash);
    const organisation = normaliseOrganisation(route.organisation);
    const switched = organisation !== this.organisation;
    const changed = switched || route.patientId !== this.route.patientId;

    // Before anything is fetched or rendered: every request takes it from here.
    setActiveOrganisation(organisation);
    this.organisation = organisation;
    this.route = route;

    if (switched) {
      // Nothing of the previous organisation may stay on screen.
      this.patient = undefined;
      this.health = undefined;
      this.confirmingDelete = false;
      this.saving = false;
      this.candidate = this.nextCandidate;
      void this.refreshHealth();
    } else if (route.view !== 'patients') {
      this.candidate = undefined;
    }
    // A form that has left the page can't report that its save has ended. That
    // save keeps the organisation it started with.
    if (route.view !== 'form') this.saving = false;
    this.nextCandidate = undefined;

    if (!route.patientId) {
      this.patient = undefined;
      return;
    }
    if (!changed && this.patient) return;

    let patient: PatientView | undefined;
    try {
      patient = await getPatient(route.patientId);
    } catch {
      patient = undefined;
    }
    // The user may have moved on while this was loading.
    if (this.organisation === organisation && this.route.patientId === route.patientId) {
      this.patient = patient;
    }
  }

  // --- working as another organisation ----------------------------------------

  /**
   * Switches organisation. The patient in context stays behind, because ids mean
   * nothing at another organisation; the patient list there then offers to open
   * or register the same person.
   */
  private onOrganisationSelect(e: CustomEvent<string>): void {
    const target = organisationInfo(e.detail);
    if (!target || this.saving || this.deleting) return;
    if (
      this.route.view === 'form' &&
      !confirm(`Switch to ${target.name}? Anything you haven't saved in this form will be lost.`)
    ) {
      return;
    }

    const here = organisationInfo();
    const candidate =
      this.patient && here ? { patient: this.patient, from: here } : this.candidate;
    this.nextCandidate = candidate?.from.id === target.id ? undefined : candidate;

    const { view } = this.route;
    const stays = view === 'dashboard' || view === 'settings';
    window.location.hash = withOrganisation(stays ? `#/${view}` : '#/patients', target.id);
  }

  private renderUnknownOrganisation() {
    return html`
      <div class="view">
        <div class="message error" data-testid="unknown-organisation">
          There is no organisation “${this.organisation}” here. Choose one at the top of the page.
        </div>
      </div>
    `;
  }

  // --- deleting the patient in context ---------------------------------------

  /**
   * Opens the confirmation dialog for the header's delete button.
   *
   * The shell owns this rather than the header because the header is purely
   * presentational, and because the shell is what holds the patient in context
   * — it is the thing that has to stop holding them once they are gone.
   */
  private async onDeleteRequest(): Promise<void> {
    const patient = this.patient;
    if (!patient) return;

    this.confirmingDelete = true;
    this.deletePreview = undefined;
    this.deleteError = '';

    try {
      const preview = await getDeletionPreview(patient.id);
      if (this.confirmingDelete && this.patient?.id === patient.id) {
        this.deletePreview = preview;
      }
    } catch {
      // Descriptive only — the dialog falls back to general wording and the
      // delete still reports exactly what it removed.
    }
  }

  private cancelDelete(): void {
    if (this.deleting) return;
    this.confirmingDelete = false;
    this.deletePreview = undefined;
  }

  /**
   * Deletes the patient in context and leaves the patient-scoped views.
   *
   * Navigating away is not cosmetic: every view below this one is keyed on a
   * patient id that no longer resolves, so staying would render a header and a
   * composition list for someone who has just been removed.
   */
  private async confirmDelete(): Promise<void> {
    const patient = this.patient;
    if (!patient || this.deleting) return;

    // The back button works during a delete. Whoever used it stays where they are.
    const organisation = this.organisation;
    const stillHere = () =>
      this.organisation === organisation && this.route.patientId === patient.id;

    this.deleting = true;
    this.deleteError = '';
    try {
      await deletePatient(patient.id);
      if (!stillHere()) {
        // Closes the dialog, unless another organisation's page closed it already.
        if (this.organisation === organisation) this.confirmingDelete = false;
        return;
      }
      this.confirmingDelete = false;
      this.deletePreview = undefined;
      this.patient = undefined;
      navigate('#/patients');
    } catch (err) {
      // Kept open, so the failure is attached to the question that caused it.
      this.deleteError = (err as Error).message;
      if (!stillHere()) alert(`${patient.name} was not deleted. ${this.deleteError}`);
    } finally {
      this.deleting = false;
    }
  }

  /** See `eps-patients` for why the surviving EHR shell is not mentioned here. */
  private deleteBody(): string {
    const base = this.deletePreview
      ? `This permanently removes the patient, their ${this.deletePreview.compositions} openEHR ` +
        `composition${this.deletePreview.compositions === 1 ? '' : 's'}, and ` +
        `${this.deletePreview.bundles} stored FHIR ` +
        `bundle${this.deletePreview.bundles === 1 ? '' : 's'}. This cannot be undone.` +
        sharedRecordNote(this.deletePreview.sharedWith)
      : 'This permanently removes the patient, their openEHR compositions and their stored ' +
        'FHIR bundles. This cannot be undone.';

    return this.deleteError ? `${base}\n\n${this.deleteError}` : base;
  }

  render() {
    const organisations = listOrganisations();
    const known = !organisations.length || Boolean(organisationInfo(this.organisation));

    return html`
      <aside class="sidebar">
        <div class="brand">
          <h1>Nictiz openEHR EMR</h1>
          <p>EPS Patient Summary</p>
        </div>

        <nav>
          ${this.navItem('#/dashboard', 'dashboard', '◧', 'Dashboard')}
          ${this.navItem('#/patients', 'patients', '👤', 'Patients')}
          ${this.navItem('#/settings', 'settings', '⚙', 'Settings')}
        </nav>

        ${this.patient
          ? html`
              <div class="sidebar-patient">
                <div class="label">In context</div>
                <div class="name">${this.patient.name}</div>
                <div>${this.patient.age != null ? `${this.patient.age} y` : 'age unknown'}</div>
              </div>
            `
          : nothing}

        <div class="sidebar-foot">
          ${isAuthenticated()
            ? html`
                <div class="sidebar-user">
                  <span class="user-name" title=${currentUser().name}>${currentUser().name}</span>
                  <button class="logout" @click=${logout} data-testid="logout">Log out</button>
                </div>
              `
            : nothing}
          <div class="conn">
            <span class="dot ${this.health?.openehr === 'up' ? 'up' : 'down'}"></span>
            ${cdrName()} ${this.health?.openehr ?? 'checking…'}
          </div>
          <div class="conn">
            <span class="dot ${this.health?.fhir === 'up' ? 'up' : 'down'}"></span>
            FHIR ${this.health?.fhir ?? 'checking…'}
          </div>
          <div class="conn">
            <span class="dot ${this.health?.openfhir === 'up' ? 'up' : 'down'}"></span>
            openFHIR ${this.health?.openfhir ?? 'checking…'}
          </div>
          <div class="conn">
            <span class="dot ${this.health?.hades === 'up' ? 'up' : 'down'}"></span>
            Hades ${this.health?.hades ?? 'checking…'}
          </div>
        </div>
      </aside>

      <div class="main" @saving-change=${(e: CustomEvent<boolean>) => (this.saving = e.detail)}>
        ${organisations.length > 1
          ? html`<eps-organisation-bar
              .organisations=${organisations}
              .active=${organisationInfo(this.organisation)?.id ?? ''}
              .status=${this.cdrStatus}
              .disabled=${this.saving || this.deleting}
              @organisation-focus=${this.refreshHealth}
              @organisation-select=${this.onOrganisationSelect}
            ></eps-organisation-bar>`
          : nothing}
        ${this.patient && this.route.view !== 'patients'
          ? html`<eps-patient-header
              .patient=${this.patient}
              @patient-delete-request=${this.onDeleteRequest}
            ></eps-patient-header>`
          : nothing}
        ${known
          ? keyed(this.organisation, this.renderView())
          : this.renderUnknownOrganisation()}
      </div>

      <eps-confirm-dialog
        .open=${this.confirmingDelete}
        .heading=${this.patient ? `Delete ${this.patient.name}?` : ''}
        .body=${this.deleteBody()}
        .confirmLabel=${this.deleting ? 'Deleting…' : 'Delete patient'}
        .destructive=${true}
        .busy=${this.deleting}
        @confirm-accept=${this.confirmDelete}
        @confirm-cancel=${this.cancelDelete}
      ></eps-confirm-dialog>
    `;
  }

  private navItem(hash: string, view: Route['view'], icon: string, label: string) {
    // Compositions and the form are both reached from Patients, so they keep
    // that nav item highlighted rather than leaving no item current.
    const active =
      this.route.view === view ||
      (view === 'patients' &&
        (this.route.view === 'compositions' ||
          this.route.view === 'region' ||
          this.route.view === 'form' ||
          this.route.view === 'summary'));

    return html`
      <button
        aria-current=${active ? 'page' : nothing}
        @click=${() => navigate(hash)}
        data-testid="nav-${view}"
      >
        <span class="nav-icon" aria-hidden="true">${icon}</span>${label}
      </button>
    `;
  }

  private renderView() {
    const { view, patientId, uid, templateId } = this.route;

    switch (view) {
      case 'patients':
        return html`<eps-patients class="view" .candidate=${this.candidate}></eps-patients>`;

      case 'compositions':
        return html`<eps-compositions
          class="view"
          .patientId=${patientId ?? ''}
          .patient=${this.patient}
        ></eps-compositions>`;

      case 'region':
        return html`<eps-region
          class="view"
          .patientId=${patientId ?? ''}
          .patient=${this.patient}
        ></eps-region>`;

      case 'form':
        return html`<eps-composition-form
          .patientId=${patientId ?? ''}
          .patient=${this.patient}
          .uid=${uid ?? ''}
          .templateId=${templateId ?? ''}
        ></eps-composition-form>`;

      case 'summary':
        return html`<eps-patient-summary
          class="view"
          .patientId=${patientId ?? ''}
          .patient=${this.patient}
          .uid=${uid ?? ''}
          .templateId=${templateId ?? ''}
          .bundleId=${this.route.bundleId ?? ''}
          .regionUid=${this.route.regionUid ?? ''}
        ></eps-patient-summary>`;

      case 'settings':
        return html`<eps-settings class="view" .health=${this.health}></eps-settings>`;

      default:
        return html`<eps-dashboard
          class="view"
          .health=${this.health}
          @health-refresh=${this.refreshHealth}
        ></eps-dashboard>`;
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'eps-app': EpsApp;
  }
}
