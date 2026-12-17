import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';

/* SmartHub drop-down in place of the browser's <select>: same value/onChange
   contract, J&J styling, full keyboard support (arrows, Home/End, Enter,
   Escape, type a letter to jump). The list is portalled so a card's
   overflow can't clip it, and it flips above the button near the bottom. */

const Chevron = ({ open }) => (
  <svg viewBox="0 0 16 16" aria-hidden="true" className={`w-3 h-3 flex-shrink-0 text-jj-gray-06 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}>
    <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Check = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" className="w-3.5 h-3.5 flex-shrink-0 text-jj-red">
    <path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const SIZES = {
  sm: 'h-7 pl-2.5 pr-2 text-[11.5px] rounded-lg',
  md: 'h-8 pl-3 pr-2.5 text-[12.5px] rounded-lg',
};

export default function JJSelect({ value, options, onChange, label, size = 'md', disabled = false, className = '', title }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const listRef = useRef(null);
  const typed = useRef({ text: '', at: 0 });
  const listId = useId();
  const current = options.find(o => String(o.value) === String(value));

  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const maxH = 320;
    const below = window.innerHeight - r.bottom - 12;
    // open downward unless that leaves too little room and there is more above
    const up = below < Math.min(220, options.length * 34 + 10) && r.top > below;
    setPos({
      left: Math.min(r.left, window.innerWidth - Math.max(r.width, 180) - 8),
      minWidth: r.width,
      top: up ? undefined : r.bottom + 6,
      bottom: up ? window.innerHeight - r.top + 6 : undefined,
      maxHeight: Math.max(160, Math.min(maxH, (up ? r.top : below) - 12)),
    });
  };

  const openList = () => {
    if (disabled) return;
    place();
    setActive(Math.max(0, options.findIndex(o => String(o.value) === String(value))));
    setOpen(true);
  };
  const close = (focusButton = true) => {
    setOpen(false);
    if (focusButton) btnRef.current?.focus();
  };
  const choose = (i) => {
    const o = options[i];
    if (!o) return;
    if (String(o.value) !== String(value)) onChange(o.value);
    close();
  };

  useLayoutEffect(() => {
    if (!open) return undefined;
    const reposition = () => place();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => { window.removeEventListener('resize', reposition); window.removeEventListener('scroll', reposition, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (!listRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // keep the highlighted option in view
  useEffect(() => {
    if (open && active >= 0) listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  const onKey = (e) => {
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); openList(); }
      return;
    }
    const last = options.length - 1;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(last, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(0, a - 1)); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(last); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(active); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Tab') close(false);
    else if (e.key.length === 1) {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase(), at: now };
      const hit = options.findIndex(o => String(o.label).toLowerCase().startsWith(typed.current.text));
      if (hit >= 0) setActive(hit);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        disabled={disabled}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onKey}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label ? `${label}: ${current?.label ?? ''}` : undefined}
        title={title}
        className={`inline-flex items-center justify-between gap-2 border bg-white font-johnson-text text-jj-gray-08 whitespace-nowrap transition-[border-color,box-shadow] duration-150 disabled:opacity-50 disabled:cursor-not-allowed ${SIZES[size]} ${open ? 'border-jj-blue-03 ring-[3px] ring-jj-blue-03/15' : 'border-jj-gray-03 hover:border-jj-gray-05'} ${className}`}
      >
        <span className="truncate font-medium">{current?.label ?? 'Choose…'}</span>
        <Chevron open={open} />
      </button>
      {open && pos && ReactDOM.createPortal(
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={label}
          aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
          className="jj-ui fixed z-[80] m-0 p-1 list-none bg-white rounded-xl border border-jj-gray-02 shadow-popover overflow-y-auto animate-menu-in"
          style={{ left: pos.left, top: pos.top, bottom: pos.bottom, minWidth: Math.max(pos.minWidth, 180), maxHeight: pos.maxHeight }}
          onMouseDown={e => e.preventDefault()}
        >
          {options.map((o, i) => {
            const selected = String(o.value) === String(value);
            return (
              <li
                key={String(o.value)}
                id={`${listId}-${i}`}
                data-i={i}
                role="option"
                aria-selected={selected}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(i)}
                className={`flex items-center justify-between gap-6 px-3 py-[7px] rounded-lg cursor-pointer text-[12.5px] font-johnson-text whitespace-nowrap ${i === active ? 'bg-jj-gray-01' : ''} ${selected ? 'text-jj-red font-bold' : 'text-jj-gray-08'}`}
              >
                <span>{o.label}</span>
                {selected ? <Check /> : <span className="w-3.5" />}
              </li>
            );
          })}
        </ul>,
        document.body
      )}
    </>
  );
}
