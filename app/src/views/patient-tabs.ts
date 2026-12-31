/** Switches between a patient's compositions here and in the whole region. */

import { html, nothing } from 'lit';

import { hasRegion, organisationInfo } from '../openehr/organisation';
import { navigate } from '../shell';

/** Nothing on a stack without Unio, which has only one of the two. */
export function patientTabs(patientId: string, current: 'compositions' | 'region') {
  if (!hasRegion()) return nothing;
  const tab = (view: 'compositions' | 'region', label: string) => html`
    <button
      aria-current=${view === current ? 'page' : nothing}
      @click=${() => navigate(`#/patients/${encodeURIComponent(patientId)}/${view}`)}
      data-testid="tab-${view}"
    >
      ${label}
    </button>
  `;
  return html`
    <div class="patient-tabs">
      ${tab('compositions', organisationInfo()?.name ?? 'This organisation')}
      ${tab('region', 'Region')}
    </div>
  `;
}
