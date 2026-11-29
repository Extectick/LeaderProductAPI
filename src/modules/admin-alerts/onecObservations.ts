/** Lightweight observer of the shared integration login. Never consumes HTTP bodies or waits for monitoring. */
export type OnecOutcome = 'available' | 'auth' | 'unavailable' | 'config' | 'invalid_response';
type PassiveOutcome = 'available' | 'auth';
type PassiveObserver = (outcome: PassiveOutcome, startedAt: number) => void;
let observer: PassiveObserver | undefined;

export function setOnecResponseObserver(sink: PassiveObserver) {
  observer = sink;
}

export function observeOnecResponse(path: string, response: Response, startedAt: number) {
  if (!observer) return;
  if (response.status === 401 || (path === '/ping' && response.status === 403)) {
    observer('auth', startedAt);
    return;
  }
  // A product-level 403, slow query or HTML proxy login page does not establish a base-wide outage.
  // Active monitoring validates the ping JSON itself, so never accept its headers as confirmation.
  if (!response.ok || path === '/ping') return;
  const type = response.headers?.get?.('content-type') ?? '';
  if (/^(application\/json\b|image\/)/i.test(type)) observer('available', startedAt);
}
