// One-off fetch of a calendar URL for import: http(s) only (webcal:// is https), bounded in time and
// size. The fetch function is injected so tests never touch the network.

import { invalid } from './agenda-validate.js';
import { MAX_ICS_BYTES } from './ics-import.js';

export type FetchLike = (url: string, init: { signal: AbortSignal; redirect: 'follow' }) => Promise<{
  ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string>;
}>;

export const FETCH_TIMEOUT_MS = 10_000;

export function normalizeCalendarUrl(raw: string): string {
  const url = raw.trim().replace(/^webcals?:\/\//i, 'https://');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid('agenda.ics.err.url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw invalid('agenda.ics.err.url');
  return parsed.toString();
}

export async function fetchCalendar(raw: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  const url = normalizeCalendarUrl(raw);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  } catch (e) {
    throw invalid('agenda.ics.err.fetch', { reason: (e as Error).message });
  }
  if (!res.ok) throw invalid('agenda.ics.err.fetch', { reason: `HTTP ${res.status}` });
  if (Number(res.headers.get('content-length') ?? 0) > MAX_ICS_BYTES) throw invalid('agenda.ics.err.tooLarge');
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_ICS_BYTES) throw invalid('agenda.ics.err.tooLarge');
  return text;
}
