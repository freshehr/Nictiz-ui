/** A patient's compositions at every organisation. The BFF asks Unio. */

import { apiFetch } from '../openehr/organisation';

/** What became of the question at one organisation. Mirrors the BFF's `region.ts`. */
export interface RegionSource {
  organisation?: string;
  name: string;
  community?: number;
  status: 'answered' | 'unknown' | 'silent';
  count: number;
  detail?: string;
}

export interface RegionComposition {
  uid: string;
  name: string;
  startTime: string;
  templateId: string;
  composer: string;
  ehrId: string;
  /** Undefined for an organisation this app can't work as. */
  organisation?: string;
  organisationName: string;
}

export interface Region {
  sources: RegionSource[];
  compositions: RegionComposition[];
  /** The patient has no BSN, so nobody else can be asked about them. */
  noBsn?: boolean;
}

async function json<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (res.ok) return JSON.parse(text) as T;
  let message = `HTTP ${res.status}`;
  try {
    const { error, detail } = JSON.parse(text) as { error?: string; detail?: string };
    message = [error, detail].filter(Boolean).join(': ') || message;
  } catch {
    // Not from the BFF; the status is all there is to say.
  }
  throw new Error(message);
}

export async function getRegion(patientId: string): Promise<Region> {
  return json(await apiFetch(`/api/patients/${encodeURIComponent(patientId)}/region`));
}

/** One of them, with its content in canonical JSON. */
export async function readRegionComposition(
  patientId: string,
  uid: string,
): Promise<RegionComposition & { composition: unknown }> {
  return json(
    await apiFetch(
      `/api/patients/${encodeURIComponent(patientId)}/region/${encodeURIComponent(uid)}`,
    ),
  );
}
