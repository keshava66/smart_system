import { useEffect, useState, useSyncExternalStore } from 'react';
import { getHolds, MAX_MS, resumeCard, signingIn, subscribe } from '../utils/signInHold';
import { usePerfTier } from '../utils/perfTier';
import { reducedMotion } from '../utils/motion';
import SessionCard from './SessionCard';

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
  const [cardDelays] = useState(() => [`-${Math.round(performance.now() % 800)}ms`, `-${Math.round(performance.now() % 1200)}ms`]);
  const fancy = usePerfTier() === 'full';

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

  // Fading: remove it when the fade is done (220 ms in index.html), straight
  // away with reduced motion. A timer rather than transitionend, which can be
  // missed or come from something inside.
  useEffect(() => {
    if (phase !== 'out') return undefined;
    const t = setTimeout(() => setPhase('gone'), reducedMotion() ? 0 : 240);
    return () => clearTimeout(t);
  }, [phase]);

  if (phase === 'gone') return null;
  // only the overlay's own fade (a button's hover colour also fires transitionend)

  // Back from the session-expired card: the same card, still signing in. The
  // page frame shows faintly through the frost as it loads underneath.
  if (resumeCard) {
    return (
      <div className={`sx-overlay${fancy ? ' frost' : ''}${phase === 'out' ? ' out' : ''}`} role="status" aria-live="polite"
>
        <SessionCard body={resumeCard.body} busy dialog={false} spinDelay={cardDelays[0]} dotsDelay={cardDelays[1]} />
      </div>
    );
  }

  return (
    <div
      className={`boot boot-veil${phase === 'out' ? ' out' : ''}`}
      role="status"
      aria-live="polite"
    >
      <img src="/sh_logo.png" alt="SmartHub" className="boot-logo" />
      <div className="boot-spin" style={{ animationDelay: spinDelay }} />
      <p className="boot-msg">Signing you in...</p>
    </div>
  );
}
