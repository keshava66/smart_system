import { useEffect } from 'react';

/* SmartHub tooltips in place of the browser's grey title boxes. Any element
   with a title inside a .jj-ui area gets a styled tip on hover or keyboard
   focus. The title is parked in data-jj-title while the tip shows and left
   as title="" (an empty title, not none, or the browser shows the parent's
   title in its own grey box, e.g. a row's tip over the warning icon inside
   it), then put back afterwards.
   Small things (icons, badges, buttons) get the tip centred under them. Wide
   things (list rows, tiles) get it beside the pointer instead: centred under
   a full-width row it lands on the next row and reads as that row's tip. */

const DELAY = 350;
let mounted = 0;
let tip = null;
let timer = null;
let owner = null;
let pointer = null; // last pointer position, null when the tip came from keyboard focus
const WIDE = 240;

function ensureTip() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.setAttribute('role', 'tooltip');
  tip.className = 'jj-tip';
  document.body.appendChild(tip);
  return tip;
}

function hide() {
  clearTimeout(timer);
  if (owner) {
    const text = owner.getAttribute('data-jj-title');
    // React may have set a fresh title while ours was parked; keep the fresh one
    if (text != null && !owner.getAttribute('title')) owner.setAttribute('title', text);
    owner.removeAttribute('data-jj-title');
    owner = null;
  }
  if (tip) tip.classList.remove('on');
}

function place(el) {
  const t = tip, r = el.getBoundingClientRect();
  const w = t.offsetWidth, h = t.offsetHeight;
  const clampX = (x) => Math.max(8, Math.min(window.innerWidth - w - 8, x));
  if (pointer && r.width > WIDE) {
    // beside the pointer, level with a slim row so it never sits on the next one
    const right = pointer.x + 16 + w < window.innerWidth - 8;
    t.style.left = `${clampX(right ? pointer.x + 16 : pointer.x - w - 16)}px`;
    const top = r.height <= 48 ? r.top + r.height / 2 - h / 2 : pointer.y + 18;
    t.style.top = `${Math.max(4, Math.min(window.innerHeight - h - 4, top))}px`;
    return;
  }
  const below = r.bottom + 8 + h < window.innerHeight - 4;
  t.style.left = `${clampX(r.left + r.width / 2 - w / 2)}px`;
  t.style.top = `${below ? r.bottom + 8 : Math.max(4, r.top - h - 8)}px`;
}

function show(el) {
  // React may have re-set the title while it was parked; that one is newer
  if (el.getAttribute('title')) { el.setAttribute('data-jj-title', el.getAttribute('title')); el.setAttribute('title', ''); }
  const text = el.getAttribute('data-jj-title');
  if (!text || !document.body.contains(el)) return;
  const t = ensureTip();
  t.textContent = text;
  t.classList.add('on');
  place(el);
}

function arm(el) {
  if (el === owner) return;
  hide();
  const text = el.getAttribute('title');
  if (!text) return;
  owner = el;
  el.setAttribute('data-jj-title', text);
  el.setAttribute('title', '');
  timer = setTimeout(() => show(el), DELAY);
}

const target = (e) => {
  const el = e.target instanceof Element ? e.target.closest('[title]') : null;
  return el && el.closest('.jj-ui') ? el : null;
};
const onOver = (e) => { pointer = { x: e.clientX, y: e.clientY }; const el = target(e); if (el) arm(el); };
const onMove = (e) => {
  pointer = { x: e.clientX, y: e.clientY };
  if (owner && tip?.classList.contains('on') && owner.getBoundingClientRect().width > WIDE) place(owner);
};
const onOut = (e) => { if (owner && !owner.contains(e.relatedTarget)) hide(); };
const onFocus = (e) => { const el = target(e); if (el && e.target.matches(':focus-visible')) { pointer = null; arm(el); } };

export default function useTitleTips() {
  useEffect(() => {
    if (mounted++ === 0) {
      document.addEventListener('pointerover', onOver);
      document.addEventListener('pointermove', onMove, { passive: true });
      document.addEventListener('pointerout', onOut);
      document.addEventListener('focusin', onFocus);
      document.addEventListener('focusout', hide);
      document.addEventListener('pointerdown', hide, true);
      window.addEventListener('scroll', hide, true);
    }
    return () => {
      if (--mounted === 0) {
        hide();
        document.removeEventListener('pointerover', onOver);
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerout', onOut);
        document.removeEventListener('focusin', onFocus);
        document.removeEventListener('focusout', hide);
        document.removeEventListener('pointerdown', hide, true);
        window.removeEventListener('scroll', hide, true);
      }
    };
  }, []);
}
