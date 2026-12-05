import { useLayoutEffect } from 'react';

// Holds for the sign-in splash (components/SignInVeil.jsx): while anything
// registers one, the splash stays up after a return from Microsoft.

export const signingIn = typeof window !== 'undefined' && window.__SH_SIGNING_IN === true;
export const MAX_MS = 20000; // never leave someone staring at the splash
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
