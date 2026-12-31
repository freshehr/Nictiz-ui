/**
 * Which organisation the EMR is working as.
 *
 * The URL holds the choice (`?org=org-b`), so a reload, a shared link, the back
 * button and a second tab all keep it, and one tab can't change where another
 * one saves. This module holds what the URL said for the code that builds
 * requests; the shell sets it on every route change, before any view renders.
 *
 * An empty id means the default organisation, and leaves the URL as it was
 * before there were organisations. Requests do name it: after a deployment that
 * changes which one is the default, an open tab must not write to the new one.
 */

export interface OrganisationInfo {
  id: string;
  name: string;
  /** Organisations in one community share a patient index. */
  community?: number;
  /** Name of the openEHR server its clinical data is in. */
  cdr: string;
}

let organisations: OrganisationInfo[] = [];
let defaultId = '';
let activeId = '';
let region = false;

/**
 * Asks the BFF which organisations there are. Called once, before the shell
 * mounts. A failure leaves the list empty, which hides the switcher; requests
 * still name the organisation from the URL, so nothing goes to another one.
 */
export async function loadOrganisations(): Promise<void> {
  try {
    const res = await fetch('/api/organisations');
    if (!res.ok) return;
    const body = (await res.json()) as {
      default?: string;
      organisations?: OrganisationInfo[];
      region?: boolean;
    };
    organisations = body.organisations ?? [];
    defaultId = body.default ?? '';
    region = body.region ?? false;
  } catch {
    // BFF down — /api/health reports that, visibly.
  }
}

export function listOrganisations(): OrganisationInfo[] {
  return organisations;
}

/** Whether a patient's compositions at other organisations can be looked up. */
export function hasRegion(): boolean {
  return region;
}

/** Position in the list, which is what gives an organisation its colour. */
export function organisationColour(id: string | undefined): string {
  const index = organisations.findIndex((o) => o.id === id);
  return index < 0 ? '' : String(index % 4);
}

/** `''` for the default organisation, so that naming it or not is the same. */
export function normaliseOrganisation(id: string | undefined): string {
  return !id || id === defaultId ? '' : id;
}

export function setActiveOrganisation(id: string | undefined): void {
  activeId = normaliseOrganisation(id);
}

export function activeOrganisation(): string {
  return activeId;
}

/** Undefined when the URL names an organisation there isn't, or none are known. */
export function organisationInfo(id: string = activeId): OrganisationInfo | undefined {
  return organisations.find((o) => o.id === (id || defaultId));
}

/** The active CDR's name, for labels. */
export function cdrName(): string {
  return organisationInfo()?.cdr ?? 'openEHR server';
}

/** A hash route with the organisation in it. The default one stays unnamed. */
export function withOrganisation(hash: string, id: string = activeId): string {
  const org = normaliseOrganisation(id);
  if (!org) return hash;
  return `${hash}${hash.includes('?') ? '&' : '?'}org=${encodeURIComponent(org)}`;
}

/**
 * `fetch` against the BFF, for one organisation.
 *
 * Work that takes several requests passes the organisation it started with:
 * the user can press the back button in between, and the rest must not end up
 * at whichever organisation is then on screen.
 */
export function apiFetch(
  path: string,
  init: RequestInit = {},
  organisation: string = activeId,
): Promise<Response> {
  const headers = new Headers(init.headers);
  const id = organisation || defaultId;
  if (id) headers.set('X-Organisation', id);
  return fetch(path, { ...init, headers });
}
