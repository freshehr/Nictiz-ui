/**
 * `<eps-region>` — a patient's compositions at every organisation, found through
 * Unio by BSN.
 *
 * To read, not to record: a new composition always belongs to the organisation
 * you work as, so there is no "New" here, and one of another organisation opens
 * as a read-only summary.
 *
 * Every organisation is listed with what it answered. "Nothing there" and "didn't
 * answer" are different things to somebody relying on this list, and a missing
 * answer is a warning above it, not a detail below.
 */

import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { getRegion, type Region, type RegionComposition, type RegionSource } from '../fhir/region';
import type { PatientView } from '../fhir/patient';
import { organisationColour, organisationInfo } from '../openehr/organisation';
import { navigate } from '../shell';
import { patientTabs } from './patient-tabs';

const ANSWER: Record<RegionSource['status'], (count: number) => string> = {
  answered: (count) => (count === 1 ? '1 composition' : `${count} compositions`),
  unknown: () => 'not registered there',
  silent: () => 'no answer',
};

@customElement('eps-region')
export class EpsRegion extends LitElement {
  /** Light DOM — all CSS lives in `src/styles`. */
  createRenderRoot() {
    return this;
  }

  @property({ attribute: false }) patientId = '';
  @property({ attribute: false }) patient?: PatientView;

  @state() private region?: Region;
  @state() private loading = false;
  @state() private error = '';

  updated(changed: PropertyValues): void {
    if (changed.has('patientId') && this.patientId) void this.load();
  }

  private async load(): Promise<void> {
    const patientId = this.patientId;
    this.region = undefined;
    this.error = '';
    this.loading = true;
    try {
      const region = await getRegion(patientId);
      if (patientId === this.patientId) this.region = region;
    } catch (err) {
      if (patientId === this.patientId) this.error = (err as Error).message;
    } finally {
      if (patientId === this.patientId) this.loading = false;
    }
  }

  private open(c: RegionComposition): void {
    const patient = `#/patients/${encodeURIComponent(this.patientId)}`;
    const uid = encodeURIComponent(c.uid);
    navigate(
      this.isOwn(c.organisation)
        ? `${patient}/compositions/${uid}?template=${encodeURIComponent(c.templateId)}`
        : `${patient}/region/${uid}`,
    );
  }

  private isOwn(organisation: string | undefined): boolean {
    return Boolean(organisation) && organisation === organisationInfo()?.id;
  }

  render() {
    return html`
      <div class="view-head">
        <h2>Compositions in the region</h2>
        <p>
          What every organisation holds for ${this.patient?.name ?? 'this patient'}, found through
          Unio by BSN.
        </p>
      </div>
      ${patientTabs(this.patientId, 'region')} ${this.renderBody()}
    `;
  }

  private renderBody() {
    if (this.loading) {
      return html`<div class="card">
        <div class="empty"><span class="spinner"></span> Asking every organisation…</div>
      </div>`;
    }
    if (this.error) {
      return html`<div class="message error" data-testid="region-error">
        Could not ask the other organisations. ${this.error}
      </div>`;
    }
    if (!this.region) return nothing;
    if (this.region.noBsn) {
      return html`<div class="card">
        <div class="empty" data-testid="region-no-bsn">
          This patient has no BSN, so they can't be looked up at other organisations.
        </div>
      </div>`;
    }

    const { sources, compositions } = this.region;
    const silent = sources.filter((s) => s.status === 'silent');
    return html`
      ${silent.length
        ? html`<div class="message warning" data-testid="region-incomplete">
            <strong>This list is incomplete.</strong> No answer from
            ${silent.map((s) => s.name).join(' and ')}, so what they hold is not shown.
          </div>`
        : nothing}

      <div class="region-sources">
        ${sources.map(
          (s) => html`
            <div
              class="region-source ${s.status}"
              data-colour=${organisationColour(s.organisation)}
              title=${s.detail ?? ''}
              data-testid="region-source-${s.organisation ?? s.name}"
            >
              <strong>${s.name}</strong>
              ${s.community === undefined
                ? nothing
                : html`<span class="muted">Community ${s.community}</span>`}
              <span>${ANSWER[s.status](s.count)}</span>
            </div>
          `,
        )}
      </div>

      <div class="card">
        <div class="card-head">
          <h3>All compositions</h3>
          <button class="btn" @click=${() => this.load()} data-testid="region-refresh">
            Refresh
          </button>
        </div>
        ${compositions.length
          ? html`<div class="region-list" data-testid="region-list">
              ${compositions.map((c) => this.renderRow(c))}
            </div>`
          : html`<div class="empty">No compositions found.</div>`}
        <p class="template-note">
          Someone who was registered or given another BSN in the last minute may not be found yet.
        </p>
      </div>
    `;
  }

  private renderRow(c: RegionComposition) {
    const own = this.isOwn(c.organisation);
    const version = c.uid.split('::')[2] ?? '1';
    return html`
      <button
        class="region-item"
        data-colour=${organisationColour(c.organisation)}
        title=${c.uid}
        @click=${() => this.open(c)}
        data-testid="region-item-${c.uid.split('::')[0]}"
      >
        <span class="region-organisation">${c.organisationName}</span>
        <span>
          <span class="when">${c.name || c.templateId}</span><br />
          <span class="uid">
            ${[c.startTime || '(no start time)', c.composer, `v${version}`].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span class="region-action">${own ? 'Open' : 'View, read-only'}</span>
        <span class="chev" aria-hidden="true">›</span>
      </button>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'eps-region': EpsRegion;
  }
}
