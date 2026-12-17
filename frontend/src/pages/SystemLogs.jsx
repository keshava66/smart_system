import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { apiJson } from '../utils/apiClient';
import { BreadcrumbSlot, useBreadcrumbExtra } from '../components/Breadcrumbs';
import { useRBAC } from '../context/RBACContext';
import { useDirectoryNames, useDirectoryPhotos } from '../hooks/useDirectoryPhotos';
import alertIcon from '/icons/JJ_Icon_Alert_RGB.svg';
import aiIcon from '/icons/JJ_Icon_AI_RGB.svg';
import checkIcon from '/icons/JJ_Icon_Check_RGB.svg';
import closeIcon from '/icons/JJ_Icon_Close.svg';
import copyIcon from '/icons/JJ_Icon_Link_RGB.svg';
import peopleIcon from '/icons/JJ_Icon_Community_RGB.svg';
import refreshIcon from '/icons/JJ_Icon_Refresh_RGB.svg';
import searchIcon from '/icons/JJ_Icon_Search_RGB.svg';
import serverIcon from '/icons/JJ_Icon_Database_RGB.svg';
import browserIcon from '/icons/JJ_Icon_Globe_RGB.svg';
import muteIcon from '/icons/JJ_Icon_Sound_Off_RGB.svg';
import chevronIcon from '/icons/JJ_Icon_Chevron_Right.svg';
import backIcon from '/icons/JJ_Icon_Chevron_Left.svg';
import pinIcon from '/icons/JJ_Icon_Pin_RGB.svg';
import personIcon from '/icons/JJ_Icon_Person_RGB.svg';
import deleteIcon from '/icons/JJ_Icon_Delete_RGB.svg';
import './SystemLogs.css';

const POLL_MS = 10_000;
const PAGE_SIZE = 25;
const RANGES = [['24h', '24H', 'last 24 hours'], ['7d', '7D', 'last 7 days'], ['30d', '30D', 'last 30 days']];
const SOURCES = [['all', 'All'], ['backend', 'Backend'], ['frontend', 'Frontend']];
const LEVELS = [['all', 'All levels'], ['error', 'Errors'], ['warning', 'Warnings']];
const STATUSES = [['open', 'Open'], ['resolved', 'Resolved'], ['muted', 'Muted'], ['all', 'All']];
const SORTS = [['last', 'Last seen'], ['count', 'Most events'], ['users', 'Most people'], ['new', 'Newest']];
const PEOPLE_SORTS = [['events', 'Most times'], ['issues', 'Most issues'], ['last', 'Latest']];
const PEOPLE_PAGE = 50;
const DEFAULTS = {
  range: '24h', source: 'all', level: 'all', status: 'open', sort: 'last', q: '', page: '1', where: '',
  issue: '', user: '', people: '', person: '',
};
// URL keys that open a panel rather than filter the list (they don't reset paging)
const PANEL_KEYS = ['page', 'issue', 'user', 'people', 'person'];
// Places that aren't a portal page (system_logs.py says when each applies)
const NOT_A_PAGE = {
  'Outside the portal': 'An API key or script, not someone in SmartHub',
  'Background work': 'Startup, a scheduled job or a worker: no one was making a request',
  'Page not recorded': 'From a browser tab opened before pages were recorded',
};
const realPages = (pages = []) => pages.filter((p) => !NOT_A_PAGE[p.page]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const pick = (value, options, fallback) => (options.some(([v]) => v === value) ? value : fallback);

const nf = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const num = (n) => (n >= 10_000 ? compact.format(n) : nf.format(n || 0));
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

function ago(iso, now = Date.now()) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const fullTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '');

function bucketLabel(startIso, i, seconds) {
  const d = new Date(new Date(startIso).getTime() + i * seconds * 1000);
  if (seconds >= 86400) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (seconds > 3600) return d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric' });
  return d.toLocaleTimeString(undefined, { hour: 'numeric' });
}

const Ic = ({ src, size = 16, className = '' }) => (
  <span className={`sl-ic ${className}`} style={{ '--i': `url("${src}")`, width: size, height: size }} aria-hidden="true" />
);

// GET that keeps the last answer on screen while the next one loads, and
// refreshes every `poll` ms while the tab is visible.
function useJson(url, poll = 0) {
  const [state, setState] = useState({ url: null, data: null, error: null, loading: !!url });
  const [nonce, setNonce] = useState(0);
  const busy = useRef(false);
  useEffect(() => {
    if (!url) { setState({ url: null, data: null, error: null, loading: false }); return undefined; }
    const ctl = new AbortController();
    busy.current = true;
    setState((s) => ({ ...s, loading: true }));
    apiJson(url, { signal: ctl.signal })
      .then((data) => { if (!ctl.signal.aborted) setState({ url, data, error: null, loading: false }); })
      .catch((error) => {
        if (!ctl.signal.aborted && error?.name !== 'AbortError') setState((s) => ({ ...s, url, error, loading: false }));
      })
      .finally(() => { if (!ctl.signal.aborted) busy.current = false; });
    return () => { ctl.abort(); busy.current = false; };
  }, [url, nonce]);
  useEffect(() => {
    if (!url || !poll) return undefined;
    // A tick never cuts short a slow answer; it waits for the next one.
    const tick = () => { if (!document.hidden && !busy.current) setNonce((n) => n + 1); };
    const t = setInterval(tick, poll);
    const onShow = tick;
    document.addEventListener('visibilitychange', onShow);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onShow); };
  }, [url, poll]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const setData = useCallback((fn) => setState((s) => ({ ...s, data: typeof fn === 'function' ? fn(s.data) : fn })), []);
  return { ...state, fresh: state.url === url, reload, setData };
}

const errText = (error) => error?.detail || error?.message || 'Something went wrong';

function useNow(ms = 15_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

// ─── small pieces ───────────────────────────────────────────────────────────

// A dropdown in the page's own style, in place of the browser's <select>,
// whose open list can't be styled. Options: [[value, label, hint?], ...].
// Keyboard like a native select: arrows, Home/End, Page Up/Down, typing jumps
// to a match, Enter picks, Esc closes. Long lists get a filter box. The list
// renders on <body> (above drawers and dialogs) and opens upwards when
// there's no room below.
const SL_SELECT_MAX_H = 340;
function SlSelect({ value, onChange, options, label, className = '', filter }) {
  const id = useId();
  const btn = useRef(null);
  const pop = useRef(null);
  const listRef = useRef(null);
  const typed = useRef({ text: '', at: 0 });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState(null);
  const canFilter = filter ?? options.length > 8;
  const currentIdx = Math.max(0, options.findIndex(([v]) => String(v) === String(value)));
  const current = options[currentIdx];
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter(([, t]) => String(t).toLowerCase().includes(q)) : options;
  }, [options, query]);

  const place = useCallback(() => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 220 && above > below;
    const width = Math.min(Math.max(r.width, 220), 440, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    setPos({ left, width, up, top: up ? null : r.bottom + 6, bottom: up ? window.innerHeight - r.top + 6 : null,
      maxH: Math.max(160, Math.min(SL_SELECT_MAX_H, up ? above : below)) });
  }, []);

  const openList = (at = currentIdx) => {
    setQuery('');
    setActive(at);
    place();
    setOpen(true);
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  const pick = (opt) => {
    if (!opt) return;
    if (String(opt[0]) !== String(value)) onChange(opt[0]);
    close();
  };

  // Follow the trigger while open: the page or a drawer may scroll under it.
  useEffect(() => {
    if (!open) return undefined;
    const onMove = () => place();
    const onDown = (e) => {
      if (btn.current?.contains(e.target) || pop.current?.contains(e.target)) return;
      close(false);
    };
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [open, place]);

  // Focus goes into the list (or its filter box) when it opens.
  useEffect(() => {
    if (!open) return;
    (pop.current?.querySelector('input') || listRef.current)?.focus({ preventScroll: true });
  }, [open]);

  // Keep the highlighted option in view.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(`[data-i="${active}"]`);
    if (typeof el?.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [open, active, shown]);

  useEffect(() => { setActive(0); }, [query]);

  // Typing a few letters jumps to the first option that starts with them.
  const typeAhead = (key, list, from) => {
    const now = Date.now();
    typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + key.toLowerCase(), at: now };
    const t = typed.current.text;
    const n = list.length;
    for (let k = 0; k < n; k += 1) {
      const i = (from + (t.length === 1 ? 1 : 0) + k) % n;
      if (String(list[i][1]).toLowerCase().startsWith(t)) return i;
    }
    return -1;
  };

  const onTriggerKey = (e) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      openList(e.key === 'ArrowUp' ? Math.max(0, currentIdx - 1) : currentIdx);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // closed: change the value straight away, like a native select
      const i = typeAhead(e.key, options, currentIdx);
      if (i >= 0 && String(options[i][0]) !== String(value)) onChange(options[i][0]);
    }
  };

  const onListKey = (e) => {
    const last = shown.length - 1;
    const move = (i) => { e.preventDefault(); setActive(Math.max(0, Math.min(last, i))); };
    switch (e.key) {
      case 'ArrowDown': move(active + 1); break;
      case 'ArrowUp': move(active - 1); break;
      case 'Home': if (!canFilter || e.target === listRef.current) move(0); break;
      case 'End': if (!canFilter || e.target === listRef.current) move(last); break;
      case 'PageDown': move(active + 8); break;
      case 'PageUp': move(active - 8); break;
      case 'Enter': e.preventDefault(); pick(shown[active]); break;
      case 'Escape': e.preventDefault(); e.stopPropagation(); close(); break;
      case 'Tab': close(false); break;
      default:
        if (!canFilter && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const i = typeAhead(e.key, shown, active);
          if (i >= 0) setActive(i);
        }
    }
  };

  const listId = `${id}-list`;
  const optId = (i) => `${id}-o${i}`;
  return (
    <>
      <button ref={btn} type="button" className={`sl-select ${open ? 'open' : ''} ${className}`} aria-label={`${label}: ${current?.[1] ?? ''}`}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined} title={String(current?.[1] ?? '')}
        onClick={() => (open ? close() : openList())} onKeyDown={onTriggerKey}>
        <span className="sl-select-v">{current?.[1]}</span>
        <span className="sl-select-chev" aria-hidden="true" />
      </button>
      {open && pos && createPortal(
        <div className={`sl-pop ${pos.up ? 'up' : ''}`} ref={pop} onKeyDown={onListKey}
          style={{ left: pos.left, width: pos.width, top: pos.top ?? undefined, bottom: pos.bottom ?? undefined, maxHeight: pos.maxH }}>
          {canFilter && (
            <label className="sl-pop-filter">
              <Ic src={searchIcon} size={14} />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Filter ${label.toLowerCase()}`}
                aria-label={`Filter ${label.toLowerCase()}`} aria-controls={listId} aria-activedescendant={shown[active] ? optId(active) : undefined}
                role="combobox" aria-expanded="true" aria-autocomplete="list" />
            </label>
          )}
          <ul ref={listRef} id={listId} role="listbox" aria-label={label} tabIndex={-1} className="sl-pop-list"
            aria-activedescendant={!canFilter && shown[active] ? optId(active) : undefined}>
            {shown.map(([v, t, hint], i) => {
              const sel = String(v) === String(value);
              return (
                <li key={String(v)} id={optId(i)} data-i={i} role="option" aria-selected={sel}
                  className={`${i === active ? 'on' : ''} ${sel ? 'sel' : ''}`}
                  onPointerMove={() => { if (i !== active) setActive(i); }}
                  onClick={() => pick([v, t])} title={String(t)}>
                  <span className="sl-pop-t">{t}</span>
                  {hint != null && <b>{hint}</b>}
                  {sel && <Ic src={checkIcon} size={14} className="sl-pop-check" />}
                </li>
              );
            })}
            {!shown.length && <li className="sl-pop-none" role="presentation">Nothing matches “{query}”</li>}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
}

const Segmented = ({ label, options, value, onChange, className = '' }) => (
  <div className={`sl-seg ${className}`} role="radiogroup" aria-label={label}>
    {options.map(([v, text]) => (
      <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''}
        onClick={() => onChange(v)}>{text}</button>
    ))}
  </div>
);

const LevelTag = ({ level }) => <span className={`sl-level ${level}`}>{level}</span>;

const SourceTag = ({ source }) => (
  <span className={`sl-source ${source}`}>
    <Ic src={source === 'backend' ? serverIcon : browserIcon} size={11} />{source === 'backend' ? 'Backend' : 'Frontend'}
  </span>
);

function Spark({ values, level }) {
  const max = Math.max(1, ...values);
  const w = 100 / Math.max(1, values.length);
  return (
    <svg className={`sl-spark ${level}`} viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">
      {values.map((v, i) => (v ? (
        <rect key={i} x={i * w + w * 0.15} width={w * 0.7} y={24 - Math.max(2, (v / max) * 24)} height={Math.max(2, (v / max) * 24)} rx={0.8} />
      ) : <rect key={i} className="z" x={i * w + w * 0.15} width={w * 0.7} y={22.5} height={1.5} />))}
    </svg>
  );
}

function Timeline({ summary }) {
  const [hover, setHover] = useState(null);
  const ref = useRef(null);
  const { errors = [], warnings = [] } = summary?.series || {};
  const n = errors.length;
  const totals = errors.map((e, i) => e + (warnings[i] || 0));
  const max = Math.max(1, ...totals);
  const onPoint = (e) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !n) return;
    const i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * n)));
    setHover({ i, x: ((i + 0.5) / n) * 100 });
  };
  if (!summary) return <div className="sl-timeline sl-skel" />;
  const w = 100 / n;
  return (
    <div className="sl-timeline">
      <div className="sl-tl-plot" ref={ref} onPointerMove={onPoint} onPointerDown={onPoint}
        onPointerLeave={(e) => { if (e.pointerType === 'mouse') setHover(null); }}>
        <svg viewBox="0 0 100 60" preserveAspectRatio="none" role="img"
          aria-label={`${num(summary.events)} events, ${RANGES.find((r) => r[0] === summary.range)?.[2]}`}>
          {totals.map((t, i) => {
            const eh = (errors[i] / max) * 56;
            const wh = ((warnings[i] || 0) / max) * 56;
            return (
              <g key={i} className={hover?.i === i ? 'hot' : ''}>
                {wh > 0 && <rect className="w" x={i * w + w * 0.12} width={w * 0.76} y={60 - eh - wh} height={wh} />}
                {eh > 0 && <rect className="e" x={i * w + w * 0.12} width={w * 0.76} y={60 - eh} height={eh} />}
                {!t && <rect className="z" x={i * w + w * 0.12} width={w * 0.76} y={58.6} height={1.4} />}
              </g>
            );
          })}
        </svg>
        {hover && (
          <div className="sl-tip" style={{ left: `clamp(70px, ${hover.x}%, calc(100% - 70px))` }} role="status">
            <b>{bucketLabel(summary.start, hover.i, summary.bucket_seconds)}</b>
            <span><i className="e" />{plural(errors[hover.i], 'error')}</span>
            <span><i className="w" />{plural(warnings[hover.i] || 0, 'warning')}</span>
          </div>
        )}
      </div>
      <div className="sl-tl-axis" aria-hidden="true">
        <span>{bucketLabel(summary.start, 0, summary.bucket_seconds)}</span>
        <span>{bucketLabel(summary.start, Math.floor(n / 2), summary.bucket_seconds)}</span>
        <span>Now</span>
      </div>
    </div>
  );
}

// Until the directory answers: "a.smith@its.jnj.com" reads as "A Smith"
const nameFromEmail = (email = '') => email.split('@')[0].split(/[._-]+/).filter(Boolean)
  .map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') || email;

const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

function hue(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 360;
  return h;
}

// Names and photos from the directory for these emails (cached for the session).
function usePeople(emails) {
  const people = useMemo(() => emails.map((email) => ({ email })), [emails.join('|')]); // eslint-disable-line react-hooks/exhaustive-deps
  const photoFor = useDirectoryPhotos(people);
  const nameFor = useDirectoryNames(people);
  return useCallback((email) => ({
    email,
    name: nameFor({ email }) || nameFromEmail(email),
    photo: photoFor({ email }) || null,
  }), [photoFor, nameFor]);
}

const Avatar = ({ who, size = 32 }) => (
  <span className="sl-avatar" style={{ width: size, height: size, '--h': hue(who.email), fontSize: size * 0.38 }} aria-hidden="true">
    {who.photo ? <img src={who.photo} alt="" /> : initials(who.name)}
  </span>
);

// A page by its breadcrumb name; the stand-ins for "not a page" look different.
const PageName = ({ page, className = '' }) => (
  NOT_A_PAGE[page]
    ? <span className={`sl-pagename none ${className}`} title={NOT_A_PAGE[page]}>{page}</span>
    : <span className={`sl-pagename ${className}`} title={page}>{page}</span>
);

const PageChips = ({ pages = [], count = 0 }) => (
  pages.length ? (
    <span className="sl-pagechips">
      <Ic src={pinIcon} size={11} />
      <PageName page={pages[0].page} />
      {count > 1 && <span className="sl-more" title={pages.slice(1).map((p) => p.page).join(', ')}>+{count - 1}</span>}
    </span>
  ) : null
);

// A modal layer (side panel, confirm box): focus moves in and stays inside,
// Esc closes it, focus goes back where it was. Only the top layer listens, so
// Esc on a confirm box over a panel closes just the box.
const layers = [];
function useModal(ref, onClose) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const me = {};
    layers.push(me);
    const back = document.activeElement;
    ref.current?.focus();
    const onKey = (e) => {
      if (layers[layers.length - 1] !== me || !ref.current) return;
      if (e.key === 'Escape') { e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== 'Tab') return;
      const items = [...ref.current.querySelectorAll('button:not(:disabled), select, input, a[href], [tabindex="0"]')]
        .filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      const inside = ref.current.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === ref.current)) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      layers.splice(layers.indexOf(me), 1);
      if (back && document.contains(back)) back.focus({ preventScroll: true });
    };
  }, [ref]);
}

// Side panel
function Drawer({ labelledBy, onClose, top, tools, children, wide = false }) {
  const panelRef = useRef(null);
  useModal(panelRef, onClose);
  return createPortal(
    <div className="sl-drawer-wrap">
      <button type="button" className="sl-scrim" aria-label="Close panel" tabIndex={-1} onClick={onClose} />
      <aside className={`sl-drawer ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} ref={panelRef}>
        <div className="sl-drawer-top">
          {top || <span />}
          <div className="sl-drawer-tools">
            {tools}
            <button type="button" className="sl-btn icon" aria-label="Close" title="Close (Esc)" onClick={onClose}><Ic src={closeIcon} size={13} /></button>
          </div>
        </div>
        {children}
      </aside>
    </div>,
    document.body,
  );
}

// "Are you sure?" for deleting. Big deletes also need a box ticked.
function ConfirmDialog({ title, body, confirmLabel, acknowledge = '', onConfirm, onCancel }) {
  const boxRef = useRef(null);
  const titleId = useId();
  const [ticked, setTicked] = useState(false);
  const [state, setState] = useState({ busy: false, error: null });
  const cancel = () => { if (!state.busy) onCancel(); };
  useModal(boxRef, cancel);
  const ready = !acknowledge || ticked;
  const go = async (e) => {
    e.preventDefault();
    if (!ready || state.busy) return;
    setState({ busy: true, error: null });
    try {
      await onConfirm();
    } catch (error) {
      setState({ busy: false, error });
    }
  };
  return createPortal(
    <div className="sl-drawer-wrap sl-confirm-wrap">
      <button type="button" className="sl-scrim" aria-label="Cancel" tabIndex={-1} onClick={cancel} />
      <form className="sl-confirm" role="alertdialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={boxRef} onSubmit={go}>
        <span className="sl-confirm-icon"><Ic src={deleteIcon} size={20} /></span>
        <h2 id={titleId}>{title}</h2>
        <div className="sl-confirm-body">{body}</div>
        {acknowledge && (
          <label className="sl-confirm-ack">
            <input type="checkbox" className="sl-check" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
            <span>{acknowledge}</span>
          </label>
        )}
        {state.error && <p className="sl-inline-err" role="alert">{errText(state.error)}</p>}
        <div className="sl-confirm-actions">
          <button type="button" className="sl-btn" onClick={cancel} disabled={state.busy}>No, keep them</button>
          <button type="submit" className="sl-btn danger" disabled={!ready || state.busy}>
            <Ic src={deleteIcon} size={13} />{state.busy ? 'Deleting…' : confirmLabel}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

// "Clean up": delete every issue with one status, or everything kept
function CleanupMenu({ stored, onPick }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!wrapRef.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') { setOpen(false); wrapRef.current?.querySelector('button')?.focus(); } };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    wrapRef.current?.querySelector('[role="menuitem"]:not(:disabled)')?.focus();
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const total = (stored?.open || 0) + (stored?.resolved || 0) + (stored?.muted || 0);
  const options = [
    ['resolved', 'Resolved issues', stored?.resolved || 0],
    ['muted', 'Muted issues', stored?.muted || 0],
    ['open', 'Open issues', stored?.open || 0],
  ];
  const pick = (status, n) => { setOpen(false); onPick(status, n); };
  const onMenuKey = (e) => {
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const items = [...wrapRef.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    const i = items.indexOf(document.activeElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <div className="sl-menu-wrap" ref={wrapRef}>
      <button type="button" className="sl-btn" aria-haspopup="menu" aria-expanded={open} aria-controls={menuId} aria-label="Clean up"
        title="Clean up: delete stored issues" onClick={() => setOpen((v) => !v)} disabled={!stored}>
        <Ic src={deleteIcon} size={14} /><span className="hide-sm">Clean up</span>
      </button>
      {open && (
        <div className="sl-menu" role="menu" id={menuId} aria-label="Delete issues" onKeyDown={onMenuKey}>
          <div className="sl-menu-label">Delete, with their history</div>
          {options.map(([status, label, n]) => (
            <button key={status} type="button" role="menuitem" disabled={!n} onClick={() => pick(status, n)}>
              <span>{label}</span><b className="num">{num(n)}</b>
            </button>
          ))}
          <div className="sl-menu-sep" />
          <button type="button" role="menuitem" className="danger" disabled={!total} onClick={() => pick('all', total)}>
            <span>Everything</span><b className="num">{num(total)}</b>
          </button>
        </div>
      )}
    </div>
  );
}

function Kpi({ label, value, hint, tone = '', icon, onClick, action }) {
  const body = (
    <>
      <div className="sl-kpi-top">{icon && <Ic src={icon} size={14} />}<span>{label}</span></div>
      <div className="sl-kpi-value num">{value}</div>
      {action ? (
        <div className="sl-kpi-foot">
          <span className="sl-kpi-hint">{hint}</span>
          <span className="sl-kpi-action">{action}<Ic src={chevronIcon} size={10} /></span>
        </div>
      ) : hint && <div className="sl-kpi-hint">{hint}</div>}
    </>
  );
  return onClick
    ? <button type="button" className={`sl-kpi link ${tone}`} onClick={onClick}>{body}</button>
    : <div className={`sl-kpi ${tone}`}>{body}</div>;
}

// ─── the page ───────────────────────────────────────────────────────────────

export default function SystemLogs() {
  const [params, setParams] = useSearchParams();
  const route = useMemo(() => {
    const email = (key) => (EMAIL.test(params.get(key) || '') ? params.get(key).toLowerCase() : '');
    return {
      range: pick(params.get('range'), RANGES, DEFAULTS.range),
      source: pick(params.get('source'), SOURCES, DEFAULTS.source),
      level: pick(params.get('level'), LEVELS, DEFAULTS.level),
      status: pick(params.get('status'), STATUSES, DEFAULTS.status),
      sort: pick(params.get('sort'), SORTS, DEFAULTS.sort),
      q: (params.get('q') || '').slice(0, 200),
      where: (params.get('where') || '').slice(0, 200),
      page: Math.max(1, parseInt(params.get('page') || '1', 10) || 1),
      issue: /^[0-9a-f]{32}$/.test(params.get('issue') || '') ? params.get('issue') : '',
      user: email('user'),
      person: email('person'),
      people: params.get('people') === '1',
    };
  }, [params]);

  const go = useCallback((patch, { replace = true } = {}) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      const resetPage = Object.keys(patch).some((k) => !PANEL_KEYS.includes(k));
      Object.entries({ ...(resetPage ? { page: '1' } : {}), ...patch }).forEach(([k, v]) => {
        if (v === undefined || v === null || v === false || String(v) === DEFAULTS[k] || v === '') next.delete(k);
        else next.set(k, String(v));
      });
      return next;
    }, { replace });
  }, [setParams]);

  const [draft, setDraft] = useState(route.q);
  useEffect(() => { setDraft(route.q); }, [route.q]);
  useEffect(() => {
    if (draft === route.q) return undefined;
    const t = setTimeout(() => go({ q: draft.trim() }), 300);
    return () => clearTimeout(t);
  }, [draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const listQs = new URLSearchParams({
    range: route.range, status: route.status, sort: route.sort, page: String(route.page), page_size: String(PAGE_SIZE),
    ...(route.source !== 'all' && { source: route.source }),
    ...(route.level !== 'all' && { level: route.level }),
    ...(route.q && { q: route.q }),
    ...(route.where && { where: route.where }),
  }).toString();
  const summary = useJson(`/api/system-logs/summary?range=${route.range}`, POLL_MS);
  const list = useJson(`/api/system-logs/issues?${listQs}`, POLL_MS);
  const pageList = useJson(`/api/system-logs/pages?range=${route.range}`, POLL_MS * 6);
  const now = useNow();

  const items = list.data?.items || [];
  const total = list.data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  useEffect(() => {
    if (list.fresh && !list.loading && route.page > pages) go({ page: pages });
  }, [list.fresh, list.loading, route.page, pages, go]);

  const filtered = route.source !== 'all' || route.level !== 'all' || route.q || route.status !== 'open' || route.where;
  const s = summary.data;
  const rangeText = RANGES.find((r) => r[0] === route.range)[2];
  const [lastUpdate, setLastUpdate] = useState(null);
  useEffect(() => { if (list.data && !list.loading) setLastUpdate(Date.now()); }, [list.data, list.loading]);

  // The page filter lists every page seen in the range, plus the chosen one
  // even if it has gone quiet since.
  const pageOptions = useMemo(() => {
    const seen = (pageList.data?.items || []).map((p) => p.page);
    return route.where && !seen.includes(route.where) ? [route.where, ...seen] : seen;
  }, [pageList.data, route.where]);
  // For the dropdowns: each page with its event count on the right.
  const pageSelectOptions = useMemo(() => {
    const counts = new Map((pageList.data?.items || []).map((p) => [p.page, p.events]));
    return [['', 'All pages'], ...pageOptions.map((p) => [p, p, counts.has(p) ? num(counts.get(p)) : undefined])];
  }, [pageOptions, pageList.data]);
  const sourceSelectOptions = useMemo(() => SOURCES.map(([v, t]) => [v, v === 'all' ? 'All sources' : t]), []);

  // An issue changed in the drawer shows its new state in the list at once.
  const patchItem = useCallback((fp, patch) => {
    list.setData((d) => (d ? { ...d, items: d.items.map((i) => (i.fingerprint === fp ? { ...i, ...patch } : i)) } : d));
  }, [list]);

  const openIssue = (fp, user = '') => go({ issue: fp, user }, { replace: false });
  const closeIssue = useCallback(() => go({ issue: '', user: '' }), [go]);
  const openPeople = () => go({ people: '1', person: '' }, { replace: false });
  const openPerson = useCallback((email) => go({ issue: '', user: '', person: email }, { replace: false }), [go]);
  const closePeople = useCallback(() => go({ people: '', person: '' }), [go]);
  const refresh = useCallback(() => { summary.reload(); list.reload(); pageList.reload(); },
    [summary.reload, list.reload, pageList.reload]); // eslint-disable-line react-hooks/exhaustive-deps

  // Deleting: one issue, the ones ticked on this page, or a whole status
  const { hasPermission } = useRBAC();
  const canDelete = hasPermission('manageSystemLogs');
  const [picked, setPicked] = useState(() => new Set());
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState('');
  useEffect(() => { setPicked(new Set()); }, [listQs]);
  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(t);
  }, [notice]);
  const togglePick = (fp) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(fp)) next.delete(fp); else next.add(fp);
    return next;
  });
  const allPicked = items.length > 0 && items.every((it) => picked.has(it.fingerprint));
  const pickAll = () => setPicked(allPicked ? new Set() : new Set(items.map((it) => it.fingerprint)));
  const afterDelete = (out) => {
    const gone = new Set(out.fingerprints || []);
    setPicked((prev) => new Set([...prev].filter((fp) => !gone.has(fp))));
    if (route.issue && gone.has(route.issue)) go({ issue: '', user: '' });
    setConfirm(null);
    setNotice(out.deleted ? `Deleted ${plural(out.deleted, 'issue')}.` : 'Nothing was left to delete.');
    refresh();
  };
  const askDelete = (fingerprints) => {
    const n = fingerprints.length;
    setConfirm({
      title: n === 1 ? 'Delete this issue?' : `Delete ${num(n)} issues?`,
      body: <p>Their counts, people, pages and stack traces go too. If the error happens again it comes back as a new issue. This is noted in the Audit Log.</p>,
      confirmLabel: n === 1 ? 'Yes, delete it' : `Yes, delete ${num(n)}`,
      run: () => (n === 1
        ? apiJson(`/api/system-logs/issues/${fingerprints[0]}`, { method: 'DELETE' })
        : apiJson('/api/system-logs/delete', { method: 'POST', body: { fingerprints } })),
    });
  };
  const askClear = (status, n) => {
    const all = status === 'all';
    setConfirm({
      title: all ? 'Delete all system logs?' : `Delete all ${status} issues?`,
      body: (
        <p>{all
          ? <>Every issue kept ({num(n)}), with all its history, is deleted for everyone. New errors keep being captured.</>
          : <>{plural(n, `${status} issue`)} and all their history are deleted for everyone, not just the ones on screen.</>}
          {' '}This is noted in the Audit Log.</p>
      ),
      confirmLabel: all ? 'Yes, delete everything' : `Yes, delete ${num(n)}`,
      acknowledge: all || n >= 50 ? "Yes, I understand this can't be undone" : '',
      run: () => apiJson('/api/system-logs/delete', { method: 'POST', body: { status } }),
    });
  };

  // Links back to the list as it is (filters kept, panels closed)
  const listLink = `/audit/system?${new URLSearchParams([...params].filter(([k]) => !['issue', 'user', 'people', 'person'].includes(k))).toString()}`;
  const panelLink = (patch) => {
    const next = new URLSearchParams([...params].filter(([k]) => !['issue', 'user', 'people', 'person'].includes(k)));
    Object.entries(patch).forEach(([k, v]) => next.set(k, v));
    return `/audit/system?${next.toString()}`;
  };

  const capture = s?.capture;
  return (
    <div className="sl" data-busy={list.loading || summary.loading ? '' : undefined}>
      <div className="sl-wrap">
        {/* Header lives in the portal's breadcrumb bar: the trail names the page,
            the live status sits in the middle, the controls on the right */}
        <BreadcrumbSlot at="lead">
          <div className="sl sl-bar" data-bc-center="">
            <span className="sl-eyebrow" title={list.error ? 'The list stopped refreshing; use refresh to try again' : 'The list refreshes by itself'}>
              <span className={`sl-live ${list.error ? 'off' : ''}`} aria-hidden="true" />
              {list.error ? 'Not updating' : `Live · ${lastUpdate ? ago(new Date(lastUpdate).toISOString(), now) : 'loading'}`}
            </span>
          </div>
        </BreadcrumbSlot>
        <BreadcrumbSlot at="end">
          <div className="sl sl-bar">
            <Segmented label="Time range" options={RANGES.map(([v, t]) => [v, t])} value={route.range} onChange={(v) => go({ range: v })} />
            {canDelete && <CleanupMenu stored={s?.stored} onPick={askClear} />}
            <button type="button" className={`sl-btn icon ${list.loading && list.data ? 'spin' : ''}`} onClick={refresh}
              title="Refresh now" aria-label="Refresh now"><Ic src={refreshIcon} /></button>
          </div>
        </BreadcrumbSlot>

        {capture && !capture.enabled && (
          <div className="sl-banner warn" role="status"><Ic src={alertIcon} />Capture is switched off on this server (SMARTHUB_SYSTEM_LOGS=false). Nothing new will appear here.</div>
        )}
        {capture?.enabled && capture.last_error && capture.last_error_at && Date.now() - new Date(capture.last_error_at).getTime() < 10 * 60_000 && (
          <div className="sl-banner warn" role="status"><Ic src={alertIcon} />Some logs couldn&apos;t be saved in the last few minutes: {capture.last_error}</div>
        )}

        <section className="sl-overview" aria-label="Overview">
          <div className="sl-kpis">
            <Kpi label="Open issues" icon={alertIcon} tone={s?.open_issues ? 'red' : 'green'}
              value={s ? num(s.open_issues) : '—'} hint={s ? (s.regressed ? `${plural(s.regressed, 'issue')} came back` : `seen in the ${rangeText}`) : ''} />
            <Kpi label="Events" value={s ? num(s.events) : '—'}
              hint={s ? `${num(s.backend)} backend · ${num(s.frontend)} frontend` : ''} />
            <Kpi label="New issues" value={s ? num(s.new_issues) : '—'} hint={s ? `first seen in the ${rangeText}` : ''} tone={s?.new_issues ? 'orange' : ''} />
            <Kpi label="People affected" icon={peopleIcon} value={s ? num(s.users) : '—'}
              hint={s ? `on ${plural(s.pages, 'page')}` : ''} onClick={openPeople} action="See who" />
          </div>
          <div className="sl-card sl-chart">
            <div className="sl-chart-head">
              <span>Events over the {rangeText}</span>
              <span className="sl-legend"><i className="e" />Errors<i className="w" />Warnings</span>
            </div>
            {summary.error && !s ? <p className="sl-inline-err">Chart unavailable: {errText(summary.error)}</p> : <Timeline summary={s} />}
          </div>
        </section>

        <section className="sl-card sl-list" aria-label="Issues">
          <div className="sl-toolbar">
            <label className="sl-search">
              <Ic src={searchIcon} size={15} />
              <input type="search" value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={200}
                placeholder="Search errors, files or endpoints" aria-label="Search issues" />
              {draft && <button type="button" aria-label="Clear search" onClick={() => setDraft('')}><Ic src={closeIcon} size={12} /></button>}
            </label>
            <Segmented label="Status" options={STATUSES} value={route.status} onChange={(v) => go({ status: v })} />
            <Segmented label="Source" options={SOURCES} value={route.source} onChange={(v) => go({ source: v })} className="hide-sm" />
            <SlSelect className="sl-where" label="Page" value={route.where} onChange={(v) => go({ where: v })}
              options={pageSelectOptions} filter={pageOptions.length > 6} />
            <SlSelect label="Level" value={route.level} onChange={(v) => go({ level: v })} options={LEVELS} />
            <SlSelect className="show-sm" label="Source" value={route.source} onChange={(v) => go({ source: v })} options={sourceSelectOptions} />
            <SlSelect label="Sort by" value={route.sort} onChange={(v) => go({ sort: v })} options={SORTS} />
          </div>
          <div className={`sl-progress ${list.loading && list.data ? 'on' : ''}`} aria-hidden="true"><span /></div>

          {canDelete && picked.size > 0 && (
            <div className="sl-bulk" role="region" aria-label="Selected issues">
              <b className="num">{num(picked.size)} selected</b>
              <button type="button" className="sl-link" onClick={() => setPicked(new Set())}>Clear selection</button>
              <button type="button" className="sl-btn danger" onClick={() => askDelete([...picked])}>
                <Ic src={deleteIcon} size={13} />Delete {num(picked.size)}</button>
            </div>
          )}
          {notice && <div className="sl-notice" role="status"><Ic src={checkIcon} size={13} />{notice}</div>}
          <div className={`sl-rows-head ${canDelete ? 'selectable' : ''}`}>
            {canDelete && items.length > 0 && (
              <input type="checkbox" className="sl-check" checked={allPicked} onChange={pickAll}
                aria-label={allPicked ? 'Unselect all issues on this page' : 'Select all issues on this page'} />
            )}
            <span>Issue</span><span className="c-trend">Trend</span><span className="c-num">Events</span><span className="c-num">People</span><span className="c-when">Last seen</span>
          </div>

          {list.error && !list.data && (
            <div className="sl-empty"><Ic src={alertIcon} size={28} /><b>Couldn&apos;t load issues</b><span>{errText(list.error)}</span>
              <button type="button" className="sl-btn" onClick={list.reload}>Try again</button></div>
          )}
          {!list.data && !list.error && Array.from({ length: 6 }, (_, i) => <div key={i} className="sl-row sl-skel-row" aria-hidden="true"><i /><i /><i /></div>)}
          {list.data && items.length === 0 && (
            filtered ? (
              <div className="sl-empty"><Ic src={searchIcon} size={28} /><b>Nothing matches</b>
                <span>No {route.status === 'all' ? '' : `${route.status} `}issues in the {rangeText} with these filters.</span>
                <button type="button" className="sl-btn" onClick={() => go({ source: 'all', level: 'all', status: 'open', q: '', where: '' })}>Clear filters</button></div>
            ) : (
              <div className="sl-empty clear"><span className="sl-ok"><Ic src={checkIcon} size={26} /></span><b>All clear</b>
                <span>No open errors or warnings in the {rangeText}.</span></div>
            )
          )}
          <ul className={`sl-rows ${canDelete ? 'selectable' : ''}`}>
            {items.map((it, i) => (
              <li key={it.fingerprint} style={{ '--d': `${Math.min(i, 12) * 22}ms` }} className={picked.has(it.fingerprint) ? 'picked' : ''}>
                {canDelete && (
                  <input type="checkbox" className="sl-check" checked={picked.has(it.fingerprint)} onChange={() => togglePick(it.fingerprint)}
                    aria-label={`Select ${it.title}`} />
                )}
                <button type="button" className={`sl-row ${it.level} ${route.issue === it.fingerprint ? 'on' : ''}`}
                  onClick={() => openIssue(it.fingerprint)} aria-current={route.issue === it.fingerprint ? 'true' : undefined}>
                  <span className="sl-row-main">
                    <span className="sl-row-tags">
                      <LevelTag level={it.level} /><SourceTag source={it.source} />
                      {it.status !== 'open' && <span className={`sl-status ${it.status}`}>{it.status}</span>}
                      {it.status === 'open' && it.reopened_at && <span className="sl-status regressed" title={`Came back ${fullTime(it.reopened_at)}`}>came back</span>}
                      {it.explained && <span className="sl-status ai" title="Has an AI explanation"><Ic src={aiIcon} size={10} />explained</span>}
                    </span>
                    <span className="sl-row-title">{it.title}</span>
                    <span className="sl-row-sub">
                      <PageChips pages={it.pages} count={it.page_count} />
                      <code>{it.culprit || '—'}</code>
                      <span className="sl-row-meta-sm">{plural(it.events, 'event')} · {plural(it.users, 'person', 'people')} · {ago(it.last_seen, now)}</span>
                    </span>
                  </span>
                  <span className="c-trend"><Spark values={it.trend} level={it.level} /></span>
                  <span className="c-num num">{num(it.events)}</span>
                  <span className="c-num num">{num(it.users)}</span>
                  <span className="c-when" title={fullTime(it.last_seen)}>{ago(it.last_seen, now)}</span>
                  <Ic src={chevronIcon} size={12} className="sl-row-go" />
                </button>
              </li>
            ))}
          </ul>
          {total > PAGE_SIZE && (
            <nav className="sl-pager" aria-label="Pages">
              <span className="num">{num((route.page - 1) * PAGE_SIZE + 1)}–{num(Math.min(total, route.page * PAGE_SIZE))} of {num(total)}</span>
              <button type="button" className="sl-btn" disabled={route.page <= 1} onClick={() => go({ page: route.page - 1 })}>Previous</button>
              <button type="button" className="sl-btn" disabled={route.page >= pages} onClick={() => go({ page: route.page + 1 })}>Next</button>
            </nav>
          )}
        </section>
      </div>

      {route.issue ? (
        <IssueDrawer fingerprint={route.issue} user={route.user} range={route.range} ai={!!s?.ai} now={now}
          onClose={closeIssue} onChanged={patchItem} onUser={(email) => go({ user: email })} onPerson={openPerson}
          onDelete={canDelete ? () => askDelete([route.issue]) : null}
          listLink={listLink}
          personCrumb={route.person ? { email: route.person, to: panelLink({ ...(route.people && { people: '1' }), person: route.person }) } : null} />
      ) : (route.people || route.person) && (
        <PeopleDrawer range={route.range} person={route.person} fromList={route.people} now={now}
          onClose={closePeople} onPerson={openPerson} onBack={() => go({ person: '' })}
          onIssue={(fp) => openIssue(fp, route.person)} listLink={listLink} peopleLink={panelLink({ people: '1' })} />
      )}

      {confirm && (
        <ConfirmDialog title={confirm.title} body={confirm.body} confirmLabel={confirm.confirmLabel}
          acknowledge={confirm.acknowledge} onCancel={() => setConfirm(null)}
          onConfirm={async () => afterDelete(await confirm.run())} />
      )}
    </div>
  );
}

// ─── one issue ──────────────────────────────────────────────────────────────

const CONTEXT_LABELS = {
  page_name: 'Page', page: 'Address', method: 'Method', path: 'Path', route: 'Route', status: 'Status', api: 'API call', logger: 'Logger',
  browser: 'Browser', viewport: 'Window', build: 'Build', kind: 'Kind',
};

// Frames in our own code stand out; library frames fade back.
function Stack({ text }) {
  const lines = (text || '').split('\n');
  return (
    <pre className="sl-stack">
      {lines.map((line, i) => {
        const ours = /File "[^"]*"/.test(line) ? !/site-packages|dist-packages|[\\/]lib[\\/]python/.test(line)
          : /\bat\b|@/.test(line) ? /\/assets\/|\/src\//.test(line) && !/node_modules|vendor/.test(line) : null;
        return <span key={i} className={ours === true ? 'ours' : ours === false ? 'lib' : ''}>{line}{'\n'}</span>;
      })}
    </pre>
  );
}

function AiPanel({ issue, ai, onExplained }) {
  const [state, setState] = useState({ busy: false, error: null });
  const result = issue.ai_result;
  const run = async (refresh) => {
    setState({ busy: true, error: null });
    try {
      const out = await apiJson(`/api/system-logs/issues/${issue.fingerprint}/explain`, { method: 'POST', body: { refresh } });
      onExplained(out);
      setState({ busy: false, error: null });
    } catch (error) {
      setState({ busy: false, error });
    }
  };
  if (!ai && !result) {
    return (
      <section className="sl-ai off">
        <div className="sl-ai-head"><Ic src={aiIcon} size={16} /><b>Explain with AI</b></div>
        <p>Needs Azure OpenAI set up on the server (the same settings the assistant uses).</p>
      </section>
    );
  }
  return (
    <section className={`sl-ai ${state.busy ? 'busy' : ''}`} aria-busy={state.busy}>
      <div className="sl-ai-head">
        <Ic src={aiIcon} size={16} /><b>{result ? 'What the AI makes of it' : 'Explain with AI'}</b>
        {result && !state.busy && ai && <button type="button" className="sl-link" onClick={() => run(true)}>Ask again</button>}
      </div>
      {state.busy && (
        <div className="sl-ai-think"><span>Reading the stack{issue.source === 'backend' ? ' and the code around it' : ' and what happened before'}…</span><i /><i /><i /></div>
      )}
      {!state.busy && !result && (
        <>
          <p>Get the likely cause, who it affects and how to fix it, from the stack{issue.source === 'backend' ? ', the code around it' : ''} and the context. Secrets and personal data are removed first.</p>
          <button type="button" className="sl-btn solid" onClick={() => run(false)}><Ic src={aiIcon} size={14} />Explain this issue</button>
        </>
      )}
      {!state.busy && result && (
        <div className="sl-ai-out">
          <p className="sl-ai-summary">{result.summary}</p>
          <div className="sl-ai-badges">
            <span className={`sl-sev ${result.severity}`}>{result.severity} severity</span>
            <span className="sl-conf">{result.confidence} confidence</span>
            {result.where && <code>{result.where}</code>}
          </div>
          {result.cause && <><h4>Likely cause</h4><p>{result.cause}</p></>}
          {result.impact && <><h4>Impact</h4><p>{result.impact}</p></>}
          {result.fix?.length > 0 && <><h4>How to fix it</h4><ol>{result.fix.map((step, i) => <li key={i}>{step}</li>)}</ol></>}
          <p className="sl-ai-foot">AI-generated from the evidence below; check it before acting.{issue.ai_by ? ` Asked by ${issue.ai_by}` : ''}{issue.ai_at ? `, ${fullTime(issue.ai_at)}.` : '.'}</p>
        </div>
      )}
      {state.error && <p className="sl-inline-err" role="alert">{errText(state.error)}</p>}
    </section>
  );
}

const PeopleRows = ({ people, whoIs, now, onPick, onPerson, picked, limit }) => (
  <ul className="sl-people">
    {people.slice(0, limit).map((p) => {
      const who = whoIs(p.email);
      return (
        <li key={p.email} className={picked === p.email ? 'on' : ''}>
          <button type="button" className="sl-person" onClick={() => onPick(p.email)}
            title={picked === p.email ? 'Show everyone again' : `Show only ${who.name}'s occurrences`}>
            <Avatar who={who} />
            <span className="sl-person-main">
              <b>{who.name}</b>
              <span>{p.email}</span>
              {p.pages?.length > 0 && <span className="sl-person-pages">{p.pages.map((pg) => <PageName key={pg} page={pg} />)}</span>}
            </span>
            <span className="sl-person-stat"><b className="num">{num(p.n)}</b><span>{p.n === 1 ? 'time' : 'times'}</span></span>
            <span className="sl-person-when" title={fullTime(p.last_seen)}>{ago(p.last_seen, now)}</span>
          </button>
          {onPerson && (
            <button type="button" className="sl-btn icon sl-person-open" title={`Everything that hit ${who.name}`}
              aria-label={`Everything that hit ${who.name}`} onClick={() => onPerson(p.email)}><Ic src={personIcon} size={13} /></button>
          )}
        </li>
      );
    })}
  </ul>
);

const PageRows = ({ pages, now, peopleLabel = true }) => (
  <ul className="sl-pagerows">
    {pages.map((p) => (
      <li key={p.page}>
        <Ic src={pinIcon} size={13} />
        <span className="sl-pagerow-main">
          <PageName page={p.page} />
          {p.path && !NOT_A_PAGE[p.page] && <code title={p.path}>{p.path}</code>}
        </span>
        <span className="sl-pagerow-stat num">{plural(p.n, 'time')}{peopleLabel && p.users !== undefined ? ` · ${plural(p.users, 'person', 'people')}` : ''}</span>
        <span className="sl-pagerow-when" title={fullTime(p.last_seen)}>{ago(p.last_seen, now)}</span>
        {p.path && !NOT_A_PAGE[p.page]
          ? <Link className="sl-link" to={p.path}>Open</Link>
          : <span className="sl-pagerow-open" />}
      </li>
    ))}
  </ul>
);

function IssueDrawer({ fingerprint, user, range, ai, now, onClose, onChanged, onUser, onPerson, onDelete, listLink, personCrumb }) {
  const detail = useJson(`/api/system-logs/issues/${fingerprint}?range=${range}${user ? `&user=${encodeURIComponent(user)}` : ''}`, POLL_MS * 2);
  const issue = detail.fresh ? detail.data : null;
  // The rest of the panel stays put while switching whose occurrences are shown
  const shown = issue || (detail.data?.fingerprint === fingerprint ? detail.data : null);
  const [pickIdx, setPickIdx] = useState(0);
  const [action, setAction] = useState({ busy: '', error: null });
  const [copied, setCopied] = useState('');
  const [allPeople, setAllPeople] = useState(false);
  const titleId = useId();
  useEffect(() => { setPickIdx(0); }, [fingerprint, user]);
  useEffect(() => { setAllPeople(false); }, [fingerprint]);

  const emails = useMemo(() => {
    const list = (shown?.people || []).slice(0, allPeople ? 200 : 8).map((p) => p.email);
    return user && !list.includes(user) ? [user, ...list] : list;
  }, [shown?.people, allPeople, user]);
  const whoIs = usePeople(emails);

  // Trail: Audit Log > System Logs > (the person this came from) > this issue
  const personName = personCrumb ? whoIs(personCrumb.email).name : '';
  const crumbs = useMemo(() => (shown ? [
    { label: 'System Logs', to: listLink },
    ...(personCrumb ? [{ label: personName, to: personCrumb.to }] : []),
    { label: shown.title.length > 70 ? `${shown.title.slice(0, 68)}…` : shown.title },
  ] : null), [shown?.title, listLink, personCrumb?.to, personName]); // eslint-disable-line react-hooks/exhaustive-deps
  useBreadcrumbExtra(crumbs, { after: 'tool' });

  const setStatus = async (status) => {
    setAction({ busy: status, error: null });
    try {
      await apiJson(`/api/system-logs/issues/${fingerprint}/status`, { method: 'PUT', body: { status } });
      detail.setData((d) => (d ? { ...d, status, reopened_at: status === 'open' ? d.reopened_at : null } : d));
      onChanged(fingerprint, { status, reopened_at: status === 'open' ? shown?.reopened_at : null });
      setAction({ busy: '', error: null });
    } catch (error) {
      setAction({ busy: '', error });
    }
  };
  const onExplained = (out) => {
    detail.setData((d) => (d ? { ...d, ai_result: out.result, ai_by: out.ai_by, ai_at: out.ai_at } : d));
    onChanged(fingerprint, { explained: true });
  };
  const copy = async (what, text) => {
    if (await copyText(text)) {
      setCopied(what);
      setTimeout(() => setCopied(''), 1500);
    }
  };

  const latest = issue?.latest || [];
  const ev = latest[Math.min(pickIdx, Math.max(0, latest.length - 1))];
  const ctx = ev?.context || {};
  const ctxRows = Object.keys(CONTEXT_LABELS).filter((k) => ctx[k] !== undefined && ctx[k] !== '');
  const showMessage = ev?.message && ev.message.trim() !== shown?.title;
  const picked = user ? whoIs(user) : null;

  return (
    <Drawer labelledBy={titleId} onClose={onClose}
      top={shown ? (
        <span className="sl-row-tags"><LevelTag level={shown.level} /><SourceTag source={shown.source} />
          <span className={`sl-status ${shown.status}`}>{shown.status}</span></span>
      ) : null}
      tools={(
        <button type="button" className="sl-btn icon" title={copied === 'link' ? 'Link copied' : 'Copy a link to this issue'}
          aria-label="Copy link" onClick={() => copy('link', window.location.href)}>
          <Ic src={copied === 'link' ? checkIcon : copyIcon} size={14} /></button>
      )}>
      {detail.error && !shown && (
        <div className="sl-empty"><Ic src={alertIcon} size={28} /><b>Couldn&apos;t open this issue</b><span>{errText(detail.error)}</span>
          <button type="button" className="sl-btn" onClick={detail.reload}>Try again</button></div>
      )}
      {!shown && !detail.error && <div className="sl-drawer-body"><div className="sl-skel sl-skel-title" /><div className="sl-skel sl-skel-block" /><div className="sl-skel sl-skel-block" /></div>}

      {shown && (
        <div className="sl-drawer-body">
          <h2 id={titleId} className="sl-drawer-title">{shown.title}</h2>
          <code className="sl-culprit">{shown.culprit}</code>

          <div className="sl-facts">
            <div><span>Events</span><b className="num">{num(shown.events_in_range)}</b><em>{RANGES.find((r) => r[0] === range)[2]}</em></div>
            <div><span>30 days</span><b className="num">{num(shown.events_kept)}</b><em>everything kept</em></div>
            <div><span>People</span><b className="num">{num(shown.users)}</b><em>on {plural(realPages(shown.pages).length, 'page')}</em></div>
            <div><span>First seen</span><b title={fullTime(shown.first_seen)}>{ago(shown.first_seen, now)}</b><em>{shown.reopened_at ? `came back ${ago(shown.reopened_at, now)}` : ' '}</em></div>
          </div>
          <div className="sl-drawer-spark">
            <Spark values={shown.trend} level={shown.level} />
            <div className="sl-tl-axis" aria-hidden="true"><span>{bucketLabel(shown.range_start, 0, shown.bucket_seconds)}</span><span>Now</span></div>
          </div>

          <div className="sl-actions">
            {shown.status !== 'resolved' && (
              <button type="button" className="sl-btn good" disabled={!!action.busy} onClick={() => setStatus('resolved')}>
                <Ic src={checkIcon} size={13} />{action.busy === 'resolved' ? 'Resolving…' : 'Resolve'}</button>
            )}
            {shown.status !== 'muted' && (
              <button type="button" className="sl-btn" disabled={!!action.busy} onClick={() => setStatus('muted')}
                title="Keep counting it, but leave it out of Open">
                <Ic src={muteIcon} size={13} />{action.busy === 'muted' ? 'Muting…' : 'Mute'}</button>
            )}
            {shown.status !== 'open' && (
              <button type="button" className="sl-btn" disabled={!!action.busy} onClick={() => setStatus('open')}>
                {action.busy === 'open' ? 'Reopening…' : 'Reopen'}</button>
            )}
            <span className="sl-actions-note">
              {shown.status === 'resolved' ? 'Comes back to Open by itself if it happens again.'
                : shown.status_by ? `${shown.status === 'muted' ? 'Muted' : 'Reopened'} by ${shown.status_by}` : ''}
            </span>
            {onDelete && (
              <button type="button" className="sl-btn danger ghost sl-actions-end" disabled={!!action.busy} onClick={onDelete}>
                <Ic src={deleteIcon} size={13} />Delete</button>
            )}
            {action.error && <span className="sl-inline-err" role="alert">{errText(action.error)}</span>}
          </div>

          <AiPanel issue={shown} ai={ai} onExplained={onExplained} />

          {shown.pages?.length > 0 && (
            <section className="sl-sec">
              <div className="sl-sec-head"><h3>Pages affected</h3><span className="sl-sec-note">{RANGES.find((r) => r[0] === range)[2]} · times over 30 days</span></div>
              <PageRows pages={shown.pages} now={now} />
            </section>
          )}

          <section className="sl-sec">
            <div className="sl-sec-head">
              <h3>People affected</h3>
              {shown.people?.length > 0 && <span className="sl-sec-note">click someone to see their occurrences</span>}
            </div>
            {shown.people?.length ? (
              <>
                <PeopleRows people={shown.people} whoIs={whoIs} now={now} picked={user} limit={allPeople ? 200 : 8}
                  onPick={(email) => onUser(user === email ? '' : email)} onPerson={onPerson} />
                {shown.people.length > 8 && (
                  <button type="button" className="sl-link sl-showall" onClick={() => setAllPeople((v) => !v)}>
                    {allPeople ? 'Show fewer' : `Show all ${num(shown.people.length)}`}</button>
                )}
              </>
            ) : <p className="sl-muted">Nobody signed in was making a request when this happened.</p>}
          </section>

          {shown.places?.length > 0 && (
            <section className="sl-sec">
              <h3>Endpoints</h3>
              <div className="sl-places">
                {shown.places.map((p) => <span key={p.place}><code>{p.place}</code><b className="num">{num(p.n)}</b></span>)}
              </div>
            </section>
          )}

          <section className="sl-sec" aria-busy={!issue}>
            <div className="sl-sec-head">
              <h3>Occurrence</h3>
              {latest.length > 1 && (
                <SlSelect label="Occurrence" value={pickIdx} onChange={(v) => setPickIdx(Number(v))}
                  options={latest.map((e, i) => [i, i === 0 ? 'Latest' : fullTime(e.occurred_at), e.user_email || undefined])} />
              )}
            </div>
            {picked && (
              <div className="sl-filterchip">
                <Avatar who={picked} size={22} />
                <span>Only <b>{picked.name}</b>&apos;s occurrences</span>
                <button type="button" className="sl-link" onClick={() => onUser('')}>Show everyone</button>
              </div>
            )}
            {issue && !ev && (
              <p className="sl-muted">{picked
                ? `No full copy was kept of ${picked.name}'s occurrences (only their count). Copies are sampled when an error repeats a lot.`
                : 'No sample kept for this one; only its count.'}</p>
            )}
            {!issue && <div className="sl-skel sl-skel-block" />}
            {ev && (
              <>
                <dl className="sl-ctx">
                  <div><dt>When</dt><dd>{fullTime(ev.occurred_at)}</dd></div>
                  {ev.user_email && <div><dt>Who</dt><dd>{ev.user_email}</dd></div>}
                  {ctxRows.map((k) => <div key={k}><dt>{CONTEXT_LABELS[k]}</dt><dd>{k === 'page_name' ? <PageName page={ctx[k]} /> : String(ctx[k])}</dd></div>)}
                </dl>
                {showMessage && <pre className="sl-message">{ev.message}</pre>}
                {ev.stack && (
                  <div className="sl-stack-wrap">
                    <div className="sl-sec-head"><h4>Stack trace</h4>
                      <button type="button" className="sl-link" onClick={() => copy('stack', ev.stack)}>{copied === 'stack' ? 'Copied' : 'Copy'}</button></div>
                    <Stack text={ev.stack} />
                  </div>
                )}
                {ctx.component_stack && (
                  <div className="sl-stack-wrap"><h4>Components</h4><Stack text={ctx.component_stack.trim()} /></div>
                )}
                {ctx.breadcrumbs?.length > 0 && (
                  <div className="sl-crumbs"><h4>What happened before</h4>
                    <ol>{ctx.breadcrumbs.slice().reverse().map((c, i) => (
                      <li key={i} className={c.type?.startsWith('console.error') ? 'bad' : ''}>
                        <span className="t">{c.at ? new Date(c.at).toLocaleTimeString() : ''}</span>
                        <span className="k">{c.type}</span><span className="x">{c.text}</span>
                      </li>
                    ))}</ol>
                  </div>
                )}
              </>
            )}
          </section>
          <p className="sl-fp">Issue {shown.fingerprint} · {plural(shown.samples, 'sample')} kept</p>
        </div>
      )}
    </Drawer>
  );
}

// ─── people ─────────────────────────────────────────────────────────────────

function PeopleDrawer({ range, person, fromList, now, onClose, onPerson, onBack, onIssue, listLink, peopleLink }) {
  const titleId = useId();
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('events');
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => { setQ(draft.trim()); setPage(1); }, 250);
    return () => clearTimeout(t);
  }, [draft]);

  const listQs = new URLSearchParams({ range, sort, page: String(page), page_size: String(PEOPLE_PAGE), ...(q && { q }) }).toString();
  const everyone = useJson(person ? null : `/api/system-logs/people?${listQs}`, POLL_MS * 3);
  const one = useJson(person ? `/api/system-logs/person?email=${encodeURIComponent(person)}&range=${range}` : null, POLL_MS * 3);
  const rows = everyone.data?.items || [];
  const total = everyone.data?.total || 0;
  const whoIs = usePeople(person ? [person] : rows.map((r) => r.email));
  const me = person ? whoIs(person) : null;
  const rangeText = RANGES.find((r) => r[0] === range)[2];

  const crumbs = useMemo(() => [
    { label: 'System Logs', to: listLink },
    ...(person ? [{ label: 'People affected', to: peopleLink }, { label: me.name }] : [{ label: 'People affected' }]),
  ], [listLink, peopleLink, person, me?.name]);
  useBreadcrumbExtra(crumbs, { after: 'tool' });

  const data = one.fresh ? one.data : null;
  return (
    <Drawer labelledBy={titleId} onClose={onClose} wide
      top={person && fromList ? (
        <button type="button" className="sl-btn sl-back" onClick={onBack}><Ic src={backIcon} size={12} />Everyone</button>
      ) : (
        <span className="sl-drawer-kicker"><Ic src={peopleIcon} size={14} />People affected · {rangeText}</span>
      )}>
      {!person && (
        <div className="sl-drawer-body">
          <h2 id={titleId} className="sl-drawer-title">Who errors hit</h2>
          <p className="sl-muted sl-lead">Everyone who hit an error or warning in the {rangeText}, with how often over the last 30 days and where.</p>
          <div className="sl-people-tools">
            <label className="sl-search">
              <Ic src={searchIcon} size={15} />
              <input type="search" value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={200}
                placeholder="Find someone by email" aria-label="Find someone" />
            </label>
            <SlSelect label="Sort people" value={sort} onChange={(v) => { setSort(v); setPage(1); }} options={PEOPLE_SORTS} />
          </div>
          {everyone.error && !everyone.data && (
            <div className="sl-empty"><Ic src={alertIcon} size={28} /><b>Couldn&apos;t load people</b><span>{errText(everyone.error)}</span>
              <button type="button" className="sl-btn" onClick={everyone.reload}>Try again</button></div>
          )}
          {!everyone.data && !everyone.error && <div className="sl-skel sl-skel-block" />}
          {everyone.data && !rows.length && (
            <div className="sl-empty clear"><span className="sl-ok"><Ic src={checkIcon} size={24} /></span>
              <b>{q ? 'Nobody matches' : 'Nobody was hit'}</b>
              <span>{q ? `No one matching "${q}" hit an error in the ${rangeText}.` : `No signed-in person hit an error in the ${rangeText}.`}</span></div>
          )}
          {rows.length > 0 && (
            <ul className="sl-people big">
              {rows.map((p) => {
                const who = whoIs(p.email);
                return (
                  <li key={p.email}>
                    <button type="button" className="sl-person" onClick={() => onPerson(p.email)}>
                      <Avatar who={who} size={38} />
                      <span className="sl-person-main">
                        <b>{who.name}</b>
                        <span>{p.email}</span>
                        <PageChips pages={p.pages} count={p.page_count} />
                      </span>
                      <span className="sl-person-stat"><b className="num">{num(p.issues)}</b><span>{p.issues === 1 ? 'issue' : 'issues'}{p.error_issues ? ` · ${num(p.error_issues)} errors` : ''}</span></span>
                      <span className="sl-person-stat t"><b className="num">{num(p.events)}</b><span>{p.events === 1 ? 'time' : 'times'}</span></span>
                      <span className="sl-person-when" title={fullTime(p.last_seen)}>{ago(p.last_seen, now)}</span>
                      <Ic src={chevronIcon} size={12} className="sl-row-go" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {total > PEOPLE_PAGE && (
            <nav className="sl-pager" aria-label="Pages of people">
              <span className="num">{num((page - 1) * PEOPLE_PAGE + 1)}–{num(Math.min(total, page * PEOPLE_PAGE))} of {num(total)}</span>
              <button type="button" className="sl-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
              <button type="button" className="sl-btn" disabled={page * PEOPLE_PAGE >= total} onClick={() => setPage(page + 1)}>Next</button>
            </nav>
          )}
        </div>
      )}

      {person && (
        <div className="sl-drawer-body">
          <div className="sl-who">
            <Avatar who={me} size={56} />
            <div>
              <h2 id={titleId} className="sl-drawer-title">{me.name}</h2>
              <a className="sl-link" href={`mailto:${person}`}>{person}</a>
            </div>
          </div>
          {one.error && !data && (
            <div className="sl-empty"><Ic src={alertIcon} size={28} /><b>Couldn&apos;t load this person</b><span>{errText(one.error)}</span>
              <button type="button" className="sl-btn" onClick={one.reload}>Try again</button></div>
          )}
          {!data && !one.error && <div className="sl-skel sl-skel-block" />}
          {data && (
            <>
              <div className="sl-facts">
                <div><span>Issues</span><b className="num">{num(data.issues.length)}</b><em>{rangeText}</em></div>
                <div><span>Times</span><b className="num">{num(data.events)}</b><em>over 30 days</em></div>
                <div><span>Pages</span><b className="num">{num(realPages(data.pages).length)}</b><em>where it hit them</em></div>
                <div><span>Last hit</span><b title={fullTime(data.last_seen)}>{data.last_seen ? ago(data.last_seen, now) : '—'}</b><em>{data.first_seen ? `first ${ago(data.first_seen, now)}` : ' '}</em></div>
              </div>
              {!data.issues.length && (
                <div className="sl-empty clear"><span className="sl-ok"><Ic src={checkIcon} size={24} /></span><b>Nothing hit them</b>
                  <span>No errors or warnings reached {me.name} in the {rangeText}.</span></div>
              )}
              {data.issues.length > 0 && (
                <section className="sl-sec">
                  <h3>What hit them</h3>
                  <ul className="sl-rows compact">
                    {data.issues.map((it) => (
                      <li key={it.fingerprint}>
                        <button type="button" className={`sl-row ${it.level}`} onClick={() => onIssue(it.fingerprint)}>
                          <span className="sl-row-main">
                            <span className="sl-row-tags">
                              <LevelTag level={it.level} /><SourceTag source={it.source} />
                              {it.status !== 'open' && <span className={`sl-status ${it.status}`}>{it.status}</span>}
                            </span>
                            <span className="sl-row-title">{it.title}</span>
                            <span className="sl-row-sub"><PageChips pages={it.pages} count={it.page_count} /></span>
                          </span>
                          <span className="sl-person-stat"><b className="num">{num(it.n)}</b><span>{it.n === 1 ? 'time' : 'times'}</span></span>
                          <span className="sl-person-when" title={fullTime(it.last_seen)}>{ago(it.last_seen, now)}</span>
                          <Ic src={chevronIcon} size={12} className="sl-row-go" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {data.pages.length > 0 && (
                <section className="sl-sec">
                  <h3>Where it hit them</h3>
                  <PageRows pages={data.pages} now={now} peopleLabel={false} />
                </section>
              )}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
