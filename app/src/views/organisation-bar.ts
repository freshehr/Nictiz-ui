/**
 * The bar above every view that says which organisation the EMR works as, and
 * switches between them.
 *
 * Always visible, because it decides where everything on the page comes from
 * and where a save goes. Presentational: the shell owns the switch, since it
 * knows whether there is a form open that would be lost.
 */

import { LitElement, html } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import type { OrganisationInfo } from '../openehr/organisation';

@customElement('eps-organisation-bar')
export class EpsOrganisationBar extends LitElement {
  /** Light DOM — all CSS lives in `src/styles`. */
  createRenderRoot() {
    return this;
  }

  @property({ attribute: false }) organisations: OrganisationInfo[] = [];
  /** The active organisation's id; one that isn't in the list selects nothing. */
  @property({ attribute: false }) active = '';
  /** `up` or `down` per organisation id, once the health check has answered. */
  @property({ attribute: false }) status: Record<string, string> = {};
  @property({ attribute: false }) disabled = false;

  private onChange(e: Event): void {
    const select = e.target as HTMLSelectElement;
    const id = select.value;
    // The switch may be declined, so the control shows the new organisation only
    // once the shell has made it the active one.
    select.value = this.active;
    this.dispatchEvent(new CustomEvent('organisation-select', { detail: id, bubbles: true }));
  }

  /** Asks for a fresh status: a server marked as down may have come back. */
  private onFocus(): void {
    this.dispatchEvent(new CustomEvent('organisation-focus'));
  }

  private option(o: OrganisationInfo) {
    const down = this.status[o.id] === 'down';
    return html`<option
      value=${o.id}
      .selected=${o.id === this.active}
      ?disabled=${down && o.id !== this.active}
    >
      ${o.name} · ${o.cdr}${down ? ' (not reachable)' : ''}
    </option>`;
  }

  render() {
    const communities = [...new Set(this.organisations.map((o) => o.community))];
    const index = this.organisations.findIndex((o) => o.id === this.active);
    const state = this.status[this.active];

    return html`
      <div class="organisation-bar" data-colour=${index < 0 ? '' : index % 4}>
        <span class="dot ${state ?? ''}" title=${state ? `openEHR server ${state}` : ''}></span>
        <label for="organisation">Working as</label>
        <select
          id="organisation"
          ?disabled=${this.disabled}
          @change=${this.onChange}
          @focus=${this.onFocus}
          data-testid="organisation-switcher"
        >
          ${index < 0 ? html`<option value="" disabled .selected=${true}>Choose…</option>` : ''}
          ${communities.map((community) => {
            const members = this.organisations.filter((o) => o.community === community);
            return community === undefined
              ? members.map((o) => this.option(o))
              : html`<optgroup label="Community ${community}">
                  ${members.map((o) => this.option(o))}
                </optgroup>`;
          })}
        </select>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'eps-organisation-bar': EpsOrganisationBar;
  }
}
