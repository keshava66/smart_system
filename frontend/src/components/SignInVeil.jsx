import { useEffect, useState, useSyncExternalStore } from 'react';
import { getHolds, MAX_MS, signingIn, subscribe } from '../utils/signInHold';

// Coming back from the Microsoft sign-in, the app used to go through three
// different spinners (auth check, permission check, page code) before the
// page showed. Instead the splash from index.html stays over everything until
// the page itself has rendered. Anything still loading on the way registers a
// hold; when there are none left for a moment, the splash fades out.

export default function SignInVeil() {
  const count = useSyncExternalStore(subscribe, getHolds, getHolds);
  const [phase, setPhase] = useState(signingIn ? 'on' : 'gone'); // on → out → gone
  // Same turn as the static splash's spinner, so the hand-over doesn't jump
  const [spinDelay] = useState(() => `-${Math.round(performance.now() % 900)}ms`);

  // Nothing holding it for two frames and a beat: the route has settled
  // (redirects from "/" briefly drop to zero holds between renders).
  useEffect(() => {
    if (phase !== 'on' || count > 0) return undefined;
    let raf = 0;
    const t = setTimeout(() => {
      raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => setPhase('out')); });
    }, 80);
    return () => { clearTimeout(t); cancelAnimationFrame(raf); };
  }, [count, phase]);

  useEffect(() => {
    if (phase !== 'on') return undefined;
    const t = setTimeout(() => setPhase('out'), MAX_MS);
    return () => clearTimeout(t);
  }, [phase]);

  if (phase === 'gone') return null;
  return (
    <div
      className={`boot boot-veil${phase === 'out' ? ' out' : ''}`}
      role="status"
      aria-live="polite"
      onTransitionEnd={() => setPhase('gone')}
      // no transition to wait for (reduced motion): drop it on the next frame
      ref={(el) => { if (el && phase === 'out' && getComputedStyle(el).transitionDuration === '0s') requestAnimationFrame(() => setPhase('gone')); }}
    >
      <img src="/sh_logo.png" alt="SmartHub" className="boot-logo" />
      <div className="boot-spin" style={{ animationDelay: spinDelay }} />
      <p className="boot-msg">Signing you in...</p>
    </div>
  );
}
