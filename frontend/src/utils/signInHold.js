import { useLayoutEffect } from 'react';

// Holds for the sign-in splash (components/SignInVeil.jsx): while anything
// registers one, the splash stays up after a return from Microsoft.

export const signingIn = typeof window !== 'undefined' && window.__SH_SIGNING_IN === true;
export const MAX_MS = 20000; // never leave someone staring at the splash

// Set by the session-expired card just before it sends you to Microsoft. On
// the way back the same card shows, still signing in, instead of the splash.
// Read once and cleared, so it only ever applies to that one return.
export const RESUME_CARD_KEY = 'sh_resume_card';
const readResume = () => {
  try {
    const raw = sessionStorage.getItem(RESUME_CARD_KEY);
    sessionStorage.removeItem(RESUME_CARD_KEY);
    const v = raw && JSON.parse(raw);
    return v && typeof v.body === 'string' ? v : null;
  } catch { return null; }
};
export const resumeCard = typeof window !== 'undefined' ? readResume() : null;
let holds = 0;
const subs = new Set();
const notify = () => subs.forEach((fn) => fn());
export const subscribe = (fn) => { subs.add(fn); return () => subs.delete(fn); };
export const getHolds = () => holds;

// While `busy`, keep the splash up (no-op outside a sign-in return).
export function useSignInHold(busy = true) {
  useLayoutEffect(() => {
    if (!signingIn || !busy) return undefined;
    holds += 1;
    notify();
    return () => { holds -= 1; notify(); };
  }, [busy]);
}
