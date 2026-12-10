import { useEffect, useState } from 'react';

// Filter rails start folded on narrow screens (phones, small tablets, a
// split-screen window) and fold again when the window gets that narrow, so the
// content isn't squeezed into a sliver beside a 250px panel. Widening leaves
// the rail as the person set it.
export const RAIL_NARROW = 1100;

export function useRailCollapse() {
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < RAIL_NARROW);
  useEffect(() => {
    const mq = window.matchMedia?.(`(max-width: ${RAIL_NARROW - 1}px)`);
    if (!mq) return undefined;
    const onChange = (e) => { if (e.matches) setCollapsed(true); };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return [collapsed, setCollapsed];
}
