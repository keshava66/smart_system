import { useEffect, useRef } from 'react';

// Shared by the account menu and the breadcrumb's "…" menu.

const ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';

const NAV_KEYS = {
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowUp: (index, count) => (index <= 0 ? count - 1 : index - 1),
  Home: () => 0,
  End: (_index, count) => count - 1,
};

export const FIRST_ITEM = NAV_KEYS.Home;
export const LAST_ITEM = NAV_KEYS.End;

export const focusMenuItem = (menu, pickIndex) => {
  const items = menu ? [...menu.querySelectorAll(ITEM_SELECTOR)] : [];
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement);
  items[pickIndex(current, items.length)].focus();
};

// Arrows, Home and End move between items. True when the key was one of them.
export const moveMenuFocus = (event, menu) => {
  const pickIndex = NAV_KEYS[event.key];
  if (!pickIndex) return false;
  event.preventDefault();
  focusMenuItem(menu, pickIndex);
  return true;
};

// Closes the menu on a press anywhere outside it. pointerdown covers mouse,
// pen and touch in one event.
export const useDismissOutside = (open, isInside, onDismiss) => {
  const latest = useRef({ isInside, onDismiss });
  latest.current = { isInside, onDismiss };

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (!latest.current.isInside(event.target)) latest.current.onDismiss();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
};
