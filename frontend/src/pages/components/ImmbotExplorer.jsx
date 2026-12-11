import React, { useState, useEffect, useCallback, useRef, useMemo, useDeferredValue } from 'react';
import ReactDOM from 'react-dom';
import LoadingSpinner from './LoadingSpinner';
import { reducedMotion } from '../../utils/motion';
import JJSelect from '../../components/JJSelect';
import ChunkExplorer, {
  Icon, Card, ErrorBanner, ChartSkeleton, NoData, CardUnavailable, Pill,
  useChartTip, fetchJson, formatCompact, blank, renderCell, STATUS_COLORS, FALLBACK_COLORS,
} from './ChunkExplorer';

import closeIcon from "/icons/JJ_Icon_Close.svg";
import searchIcon from "/icons/JJ_Icon_Search_RGB.svg";
import chevronRightIcon from "/icons/JJ_Icon_Chevron_Right.svg";
import recordsIcon from "/icons/JJ_Icon_Records_Information_RGB.svg";
import checkIcon from "/icons/JJ_Icon_Check_RGB.svg";
import calendarIcon from "/icons/JJ_Icon_Calendar_RGB.svg";
import editIcon from "/icons/JJ_Icon_Edit_RGB.svg";

// IMMBOT tab - Postgres regulatory.unstructured_metadata.rimdocs_immbot_palm_approved_metadata.
// One row per RIMDocs object per product code. Chunks come from
// rimdocs_extracts_core.doc_chunks_clinical_immbot_second_new (file_name = r_object_id.pdf),
// loaded per document in the panel only. Data table and
// Breakdown come from ChunkExplorer; Explore and the document panel are here.

// same order as the data table columns (Object ID and EDMS number are under Search fields)
const FILTERS = [
  { col: 'HAS_CHUNKS', label: 'Has chunks' },
  { col: 'PRODUCT_CODE', label: 'Product code' },
  { col: 'JJ_PROD_DISP_NAME', label: 'Product' },
  { col: 'R_VERSION_LABEL', label: 'Version label' },
  { col: 'A_STATUS', label: 'Status' },
  { col: 'DOMAIN', label: 'Domain' },
  { col: 'ARTIFACT_NAME', label: 'Artifact' },
  { col: 'JJ_ARTIFACT_SHORT_NAME', label: 'Artifact short name' },
  { col: 'JJ_COMPONENT_NAME', label: 'Component' },
  { col: 'R_OBJECT_TYPE', label: 'Object type' },
  { col: 'JJ_COMPOUND_ASSET', label: 'Compound' },
  { col: 'JJ_PRODUCT_CLASS', label: 'Product class' },
  { col: 'STUDY_NAME', label: 'Study' },
  { col: 'STUDY_TYPE', label: 'Study type' },
  { col: 'JJ_APPLICATION_TYPE', label: 'Application type' },
  { col: 'JJ_REGION_COUNTRY', label: 'Region / country' },
  { col: 'REGION', label: 'Region' },
  { col: 'COUNTRY', label: 'Country' },
  { col: 'LANGUAGES', label: 'Language' },
  { col: 'A_CONTENT_TYPE', label: 'Content type' },
  { col: 'SECURITY_MODEL', label: 'Security model' },
  { col: 'I_LATEST_FLAG', label: 'Latest version flag' },
];
const LABELS = Object.fromEntries(FILTERS.map(f => [f.col, f.label]));
const COLUMN_LABELS = {
  ...LABELS,
  OBJECT_NAME: 'Object name', JJ_TITLE: 'Title', EDMS_NUMBER: 'EDMS number', APPROVED_DATE: 'Approved',
  COUNTRY_CODE: 'Country code', LANGUAGE_CODE: 'Language code',
  R_OBJECT_ID: 'Object ID', I_LATEST_FLAG: 'Latest version',
};

const SEARCHES = [
  { col: 'OBJECT_NAME', ph: 'Object name contains…' },
  { col: 'JJ_TITLE', ph: 'Title contains…' },
  { col: 'EDMS_NUMBER', ph: 'EDMS number contains…' },
  { col: 'R_OBJECT_ID', ph: 'Object ID contains…' },
  { col: 'STUDY_NAME', ph: 'Study contains…' },
  { col: 'PRODUCT_CODE', ph: 'Product code contains…' },
];

// columns the API sends that aren't listed get appended at the end
const DOC_TABLE_ORDER = [
  'PRODUCT_CODE', 'JJ_PROD_DISP_NAME', 'R_OBJECT_ID', 'HAS_CHUNKS', 'EDMS_NUMBER', 'R_VERSION_LABEL',
  'OBJECT_NAME', 'JJ_TITLE', 'A_STATUS', 'APPROVED_DATE',
  'DOMAIN', 'ARTIFACT_NAME', 'JJ_ARTIFACT_SHORT_NAME', 'JJ_COMPONENT_NAME', 'R_OBJECT_TYPE',
  'JJ_COMPOUND_ASSET', 'JJ_PRODUCT_CLASS',
  'STUDY_NAME', 'STUDY_TYPE', 'JJ_APPLICATION_TYPE', 'JJ_REGION_COUNTRY', 'REGION', 'COUNTRY',
  'COUNTRY_CODE', 'LANGUAGES', 'LANGUAGE_CODE', 'A_CONTENT_TYPE', 'SECURITY_MODEL', 'I_LATEST_FLAG',
];

const META_FIELDS = [
  'HAS_CHUNKS', 'EDMS_NUMBER', 'JJ_TITLE', 'A_STATUS', 'R_VERSION_LABEL', 'I_LATEST_FLAG', 'APPROVED_DATE',
  'DOMAIN', 'R_OBJECT_TYPE', 'ARTIFACT_NAME', 'JJ_ARTIFACT_SHORT_NAME', 'JJ_COMPONENT_NAME',
  'JJ_COMPOUND_ASSET', 'JJ_PROD_DISP_NAME', 'JJ_PRODUCT_CLASS', 'STUDY_NAME', 'STUDY_TYPE',
  'JJ_APPLICATION_TYPE', 'JJ_REGION_COUNTRY', 'REGION', 'COUNTRY', 'COUNTRY_CODE', 'LANGUAGES',
  'LANGUAGE_CODE', 'A_CONTENT_TYPE', 'SECURITY_MODEL', 'R_OBJECT_ID',
];

// small cards under the main charts
const SMALL_CHARTS = [
  { col: 'DOMAIN', title: 'Domain' },
  { col: 'JJ_COMPONENT_NAME', title: 'Component' },
  { col: 'R_VERSION_LABEL', title: 'Version label' },
  { col: 'JJ_REGION_COUNTRY', title: 'Region / country' },
  { col: 'A_CONTENT_TYPE', title: 'Content type' },
  { col: 'STUDY_TYPE', title: 'Study type' },
];

/* ------------------------------ data hook ------------------------------ */

// Loads `path` for the current filters; refetches when filters / reload / extra change.
function useScoped(ctx, slot, path, extra = {}, enabled = true) {
  const [state, setState] = useState({ loading: enabled });
  const [retry, setRetry] = useState(0);
  const extraKey = JSON.stringify(extra);
  useEffect(() => {
    if (!enabled) return undefined;
    const abort = new AbortController();
    const alive = () => !abort.signal.aborted;
    const bypass = ctx.takeBypass(slot);
    ctx.setBusy(slot, true);
    setState(s => ({ ...s, loading: true, error: null }));
    fetchJson(`${ctx.api}${path}?${ctx.scopeParams({ ...extra, bypass_cache: bypass ? 'true' : '' })}`, { signal: abort.signal })
      .then(d => { if (alive()) { setState({ data: d, loading: false }); ctx.synced(); } })
      .catch(e => { if (alive()) setState(s => ({ ...s, error: e.message, loading: false })); })
      .finally(() => { if (alive()) ctx.setBusy(slot, false); });
    return () => { abort.abort(); ctx.setBusy(slot, false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.scopeKey, ctx.reloadKey, extraKey, enabled, retry]);
  return { ...state, retry: () => setRetry(r => r + 1) };
}

function Body({ st, height, render }) {
  if (st.loading && !st.data) return <ChartSkeleton height={height} />;
  if (st.error) return <CardUnavailable message={st.error} onRetry={st.retry} />;
  if (!st.data?.rows?.length) return <NoData />;
  return <div className={st.loading ? 'opacity-50 pointer-events-none' : ''}>{render(st.data.rows)}</div>;
}

function SqlLink({ ctx, title, sql }) {
  if (!ctx.canViewSql || !sql) return null;
  return <button onClick={() => ctx.openSql(title, sql)} className="p-1.5 -m-1.5 text-[10.5px] font-johnson-text text-jj-blue-03 underline flex-shrink-0">SQL</button>;
}

// IMMBOT has an "HA Approved" status the shared map doesn't know
const IMMBOT_STATUS_COLORS = { ...STATUS_COLORS, 'HA Approved': '#53ce76' };
const yearOf = (v) => (blank(v) ? null : String(v).slice(0, 4));

/* ------------------------------ explore ------------------------------ */

// Everything on Explore comes from one /overview call (KPIs, every per-document
// facet, approvals by month). Only product columns picked in "Documents by"
// other than Compound need their own request.
const OVERVIEW_COLS = new Set(FILTERS.map(f => f.col).filter(c => !['PRODUCT_CODE', 'JJ_PROD_DISP_NAME', 'JJ_PRODUCT_CLASS'].includes(c)));

// months -> quarter / year buckets, done here so switching is instant
function bucketMonths(months, granularity) {
  if (granularity === 'month') return months.map(([p, n]) => ({ period: p, count: n }));
  const out = new Map();
  months.forEach(([p, n]) => {
    const d = new Date(p);
    if (isNaN(d)) return;
    const m = granularity === 'year' ? 0 : Math.floor(d.getUTCMonth() / 3) * 3;
    const key = new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString();
    out.set(key, (out.get(key) || 0) + n);
  });
  return [...out.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([period, count]) => ({ period, count }));
}

const pctOf = (n, t) => {
  if (!t) return '';
  const p = (n / t) * 100;
  if (p >= 9.95) return `${Math.round(p)}%`; // 9.97 would print as 10.0%
  if (p >= 1) return `${p.toFixed(1)}%`;
  return p > 0 ? '<1%' : '0%';
};
// a value that is only punctuation (",", "-", ";") is almost certainly a load error
const isOdd = (v) => typeof v === 'string' && /^[\s,.;:\-_/|]+$/.test(v) && v.trim() !== '';
// a value that's only punctuation: warning icon, then the raw value a bit
// bigger and bold so a lone comma doesn't read as a dot; the why is in the icon's tooltip
function OddIcon({ v, className = '' }) {
  return (
    <span title={`"${v}" looks like a data error: the value is only punctuation`} className={`inline-flex flex-shrink-0 text-[#a14800] cursor-help ${className}`}>
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-label="Possible data error">
        <path d="M8 1.8 15 14H1L8 1.8Z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M8 6.2v3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="8" cy="11.7" r=".9" fill="currentColor" />
      </svg>
    </span>
  );
}

function OddValue({ v, icon = true }) {
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0 align-middle">
      {icon && <OddIcon v={v} />}
      <span className="text-[15px] leading-none font-bold text-jj-gray-08 whitespace-pre truncate">{v}</span>
    </span>
  );
}
const show = (col, v) => (col === 'I_LATEST_FLAG' ? (String(v) === '1' ? 'Latest' : String(v) === '0' ? 'Not latest' : String(v)) : String(v));
const isSel = (ctx, col, v) => (ctx.filters?.[col] || []).includes(String(v));

// facet rows -> named values (largest first) plus one blank total
function splitBlanks(rows = []) {
  const vals = [];
  let blanks = 0;
  rows.forEach(([v, n]) => { if (blank(v)) blanks += n; else vals.push([v, n]); });
  return { vals, blanks, total: vals.reduce((a, r) => a + r[1], 0) + blanks };
}

// width of an element, kept current; layouts switch on the card's own width,
// not the window's, because the filter panel can be open or closed
function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

// field profile: one J&J accent per top value, warm grey for the rest
const MIX = ['#0f68b2', '#328714', '#ff6017', '#8c3bbb', '#f7b928'];
const OTHER = '#a39992';

function SectionHead({ title, lead, sub, children }) {
  return (
    <div className="flex items-center gap-3 px-5 pt-4 pb-3 flex-wrap min-h-[58px]">
      <div className="text-[14px] font-johnson-text font-bold text-jj-gray-08 whitespace-nowrap">{title}</div>
      {lead}
      {sub && <div className="text-[11.5px] font-johnson-text text-jj-gray-06 min-w-0">{sub}</div>}
      <div className="ml-auto flex items-center gap-2">{children}</div>
    </div>
  );
}

/* ---- hero: the count, the status donut and four tiles ---- */

function HeroDonut({ segments, size = 116, stroke = 13 }) {
  const tip = useChartTip();
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const total = segments.reduce((a, x) => a + x.count, 0);
  const rows = [{ label: 'Documents by status', header: true }, ...segments.map(x => ({ label: x.label, value: x.count, color: x.color }))];
  let off = 0;
  return (
    <>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90 flex-shrink-0" role="img" aria-label="Documents by status">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#f1efed" strokeWidth={stroke} />
        {segments.map((x) => {
          const len = total ? (x.count / total) * c : 0;
          const el = (
            <circle key={x.label} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={x.color} strokeWidth={stroke}
              strokeDasharray={`${Math.max(len - (segments.length > 1 ? 1.5 : 0), 0.8)} ${c}`} strokeDashoffset={-off}
              onMouseMove={(e) => tip.show(e, rows)} onMouseLeave={tip.hide} />
          );
          off += len;
          return el;
        })}
      </svg>
      {tip.node}
    </>
  );
}

/* ---- ranked list: rank, label, bar, docs, share (and optional running share) ---- */

function RankList({ ctx, col, rows, total, colLabel, running = false, max = 15, compact = false }) {
  const top = rows.slice(0, max);
  const hi = top[0]?.[1] || 1;
  let run = 0;
  // narrow cards drop the bar; the numbers carry the ranking on their own
  const grid = compact
    ? (running ? 'grid-cols-[26px_minmax(0,1fr)_56px_44px_50px]' : 'grid-cols-[26px_minmax(0,1fr)_58px_48px]')
    : running
      ? 'grid-cols-[26px_minmax(0,1fr)_minmax(70px,130px)_58px_48px_54px]'
      : 'grid-cols-[26px_minmax(0,1fr)_minmax(80px,170px)_62px_50px]';
  return (
    <div>
      <div className={`grid ${grid} gap-3 items-center h-8 border-b border-jj-gray-02 text-[11px] font-johnson-text text-jj-gray-05`}>
        <span /><span>{colLabel}</span>{!compact && <span />}<span className="text-right">Docs</span><span className="text-right">Share</span>{running && <span className="text-right">Running</span>}
      </div>
      {top.map(([v, n], i) => {
        run += n;
        const sel = isSel(ctx, col, v);
        return (
          <button key={String(v)} onClick={() => ctx.toggleFilter(col, v)}
            title={`${show(col, v)}: ${n.toLocaleString()} documents (${pctOf(n, total)}). Click to ${sel ? 'remove the filter' : 'filter'}.`}
            className={`w-[calc(100%+12px)] -mx-1.5 px-1.5 grid ${grid} gap-3 items-center h-9 rounded-lg text-left font-johnson-text text-[12.5px] transition-colors ${sel ? 'bg-jj-red/[.06]' : 'hover:bg-jj-gray-01'}`}>
            <span className={`justify-self-center w-6 h-6 rounded-md grid place-items-center text-[11px] font-bold tabular-nums ${i < 3 ? 'bg-jj-red/[.08] text-jj-red' : 'bg-jj-gray-01 text-jj-gray-06'}`}>{i + 1}</span>
            <span className={`truncate text-jj-gray-08 ${sel ? 'font-bold' : ''}`}>{isOdd(v) ? <OddValue v={v} /> : v}</span>
            {!compact && (
              <span className="h-2 rounded-full bg-jj-gray-01 overflow-hidden">
                <span className={`block h-full rounded-full ${sel ? 'bg-jj-red' : 'bg-gradient-to-r from-jj-blue-05 to-jj-blue-03'}`} style={{ width: `${(n / hi) * 100}%` }} />
              </span>
            )}
            <span className="text-right tabular-nums font-bold text-jj-gray-08">{formatCompact(n)}</span>
            <span className="text-right tabular-nums text-jj-gray-06">{pctOf(n, total)}</span>
            {running && <span className="text-right tabular-nums text-jj-gray-05">{pctOf(run, total)}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ListFoot({ shown, vals, blanks, total }) {
  const more = vals.length - shown;
  if (more <= 0 && !blanks) return null;
  const heavy = blanks / (total || 1) > 0.2;
  return (
    <div className="flex gap-4 mt-2 pt-2.5 border-t border-dashed border-jj-gray-03 text-[11.5px] font-johnson-text text-jj-gray-06">
      {more > 0 && <span>{more.toLocaleString()} more values</span>}
      {blanks > 0 && <span className={heavy ? 'text-[#a14800]' : ''}>Blank: {formatCompact(blanks)} ({pctOf(blanks, total)})</span>}
    </div>
  );
}

/* ---- approvals over time ---- */

// years with under 1% of the peak year's documents before the data really
// starts (outlier dates back to 1935) are noted under the chart, not drawn
// width and height of an element, kept current (the approvals chart fills its bento tile)
function useSize() {
  const ref = useRef(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

function trimEarly(months) {
  const byYear = new Map();
  months.forEach(([p, n]) => { const y = new Date(p).getUTCFullYear(); if (!isNaN(y)) byYear.set(y, (byYear.get(y) || 0) + n); });
  const peak = Math.max(0, ...byYear.values());
  const years = [...byYear.keys()].sort((a, b) => a - b);
  const start = years.find(y => byYear.get(y) >= peak * 0.01) ?? years[0];
  const early = months.filter(([p]) => new Date(p).getUTCFullYear() < start);
  return { start, oldest: years[0], earlyCount: early.reduce((a, r) => a + r[1], 0), kept: months.filter(([p]) => new Date(p).getUTCFullYear() >= start) };
}

const periodLabel = (iso, g) => {
  const d = new Date(iso);
  if (g === 'year') return String(d.getUTCFullYear());
  if (g === 'quarter') return `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`;
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};

function ApprovalsChart({ rows, granularity, height = 210 }) {
  const tip = useChartTip();
  const [boxRef, boxWidth] = useWidth();
  if (!rows.length) return <NoData />;
  const W = 1000, L = 46, R = 10, T = 22, B = 4, iw = W - L - R, ih = height - T - B;
  const max = Math.max(...rows.map(r => r.count), 1);
  const step = [1, 2, 2.5, 5, 10].map(m => m * 10 ** Math.floor(Math.log10(max / 3 || 1))).find(x => x * 3 >= max) || max / 3;
  const top = step * 3;
  const x = (i) => L + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  const y = (n) => T + ih - (n / top) * ih;
  const line = rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(r.count).toFixed(1)}`).join(' ');
  const pk = rows.reduce((b, r, i) => (r.count > rows[b].count ? i : b), 0);
  // about one label per 80px of chart, so they never run into each other
  const slots = Math.max(2, Math.floor((boxWidth || 800) / (granularity === 'year' ? 64 : 92)));
  const every = Math.max(1, Math.ceil(rows.length / slots));
  const pkLeft = (x(pk) / W) * 100;
  return (
    <div className="relative" ref={boxRef}>
      <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" className="block w-full" style={{ height }} role="img" aria-label="Documents approved over time">
        <defs>
          <linearGradient id="immbot-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#eb1700" stopOpacity=".16" />
            <stop offset="1" stopColor="#eb1700" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map(k => (
          <line key={k} x1={L} x2={W - R} y1={y(k * step)} y2={y(k * step)} stroke={k ? '#f1efed' : '#d5cfc9'} vectorEffect="non-scaling-stroke" />
        ))}
        <path d={`${line} L${x(rows.length - 1)} ${T + ih} L${x(0)} ${T + ih} Z`} fill="url(#immbot-area)" />
        <path d={line} fill="none" stroke="#eb1700" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        <line x1={x(pk)} x2={x(pk)} y1={y(rows[pk].count)} y2={T + ih} stroke="#eb1700" strokeDasharray="2 3" opacity=".45" vectorEffect="non-scaling-stroke" />
        {rows.map((r, i) => (
          <rect key={r.period} x={x(i) - iw / rows.length / 2} y={T} width={iw / rows.length} height={ih} fill="transparent"
            onMouseMove={(e) => tip.show(e, [{ label: periodLabel(r.period, granularity), header: true }, { label: 'Documents', value: r.count, color: '#eb1700' }])}
            onMouseLeave={tip.hide} />
        ))}
      </svg>
      {/* the peak marker is HTML so it stays round when the SVG stretches */}
      <span className="absolute w-[9px] h-[9px] rounded-full bg-white border-2 border-jj-red -translate-x-1/2 -translate-y-1/2 pointer-events-none"
        style={{ left: `${pkLeft}%`, top: y(rows[pk].count) }} />
      <span className={`absolute text-[11.5px] font-johnson-text text-jj-gray-07 whitespace-nowrap pointer-events-none ${pkLeft > 80 ? '-translate-x-full pr-2' : 'pl-2'}`}
        style={{ left: `${pkLeft}%`, top: y(rows[pk].count) - 20 }}>
        Peak <b className="text-jj-gray-08 tabular-nums">{rows[pk].count.toLocaleString()}</b> in {periodLabel(rows[pk].period, granularity)}
      </span>
      <div className="absolute left-0 top-0 pointer-events-none" style={{ width: (L / W) * 100 + '%', height }}>
        {[0, 1, 2, 3].map(k => (
          <span key={k} className="absolute right-2 text-[10.5px] font-johnson-text text-jj-gray-05 tabular-nums" style={{ top: y(k * step) - 7 }}>{formatCompact(k * step)}</span>
        ))}
      </div>
      <div className="relative h-5 mt-1 text-[10.5px] font-johnson-text text-jj-gray-06">
        {rows.map((r, i) => (i % every === 0 ? (
          <span key={r.period} className="absolute -translate-x-1/2 whitespace-nowrap tabular-nums" style={{ left: `${(x(i) / W) * 100}%` }}>{periodLabel(r.period, granularity)}</span>
        ) : null))}
      </div>
      {tip.node}
    </div>
  );
}

/* ---- field profile ---- */

const PROFILE_FIELDS = [
  'DOMAIN', 'JJ_COMPONENT_NAME', 'R_VERSION_LABEL', 'JJ_REGION_COUNTRY', 'REGION', 'COUNTRY', 'LANGUAGES',
  'A_CONTENT_TYPE', 'R_OBJECT_TYPE', 'JJ_ARTIFACT_SHORT_NAME', 'JJ_APPLICATION_TYPE', 'I_LATEST_FLAG',
  'STUDY_TYPE', 'STUDY_NAME', 'SECURITY_MODEL', 'HAS_CHUNKS',
];
const PROFILE_GRID = 'grid-cols-[minmax(140px,190px)_minmax(0,1fr)_minmax(150px,220px)_100px_20px]';

function BlankBadge({ share }) {
  const all = share >= 0.999, hi = share > 0.2;
  const cls = all ? 'bg-jj-red/[.08] text-jj-red font-bold' : hi ? 'bg-jj-orange-03/[.12] text-[#a14800] font-bold' : 'bg-jj-gray-01 text-jj-gray-06';
  const text = all ? 'All blank' : share ? `${pctOf(share, 1)} blank` : 'None blank';
  return <span className={`justify-self-end rounded-full px-2.5 py-[3px] text-[11px] font-johnson-text whitespace-nowrap ${cls}`}>{text}</span>;
}

function ProfileRow({ ctx, col, rows, open, onToggle, compact }) {
  const { vals, blanks, total } = splitBlanks(rows);
  const share = total ? blanks / total : 0;
  const other = vals.slice(MIX.length).reduce((a, r) => a + r[1], 0);
  const label = LABELS[col] || col;
  // value bars scale to the top value; a big blank share just fills its bar
  const hi = Math.max(vals[0]?.[1] || 0, 1);
  const anySel = vals.some(([v]) => isSel(ctx, col, v));
  return (
    <>
      <div role="button" tabIndex={0} aria-expanded={open} onClick={onToggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
        className={`grid ${compact ? 'grid-cols-[minmax(0,1fr)_auto_14px] gap-x-3 gap-y-2 py-3' : `${PROFILE_GRID} gap-5`} items-center min-h-[52px] mx-2.5 px-3 rounded-xl cursor-pointer transition-colors ${open ? 'bg-jj-gray-01' : 'hover:bg-jj-gray-01'}`}>
        <div className="min-w-0">
          <div className="text-[13px] font-johnson-text font-bold text-jj-gray-08 truncate">{label}</div>
          <div className="text-[11px] font-johnson-text text-jj-gray-05 truncate">
            {vals.length ? `${vals.length.toLocaleString()} distinct values` : 'No values loaded'}
            {compact && vals.length > 0 && <>, most common <span className="text-jj-gray-07">{isOdd(vals[0][0]) ? <OddValue v={vals[0][0]} /> : show(col, vals[0][0])} {pctOf(vals[0][1], total)}</span></>}
          </div>
        </div>
        {/* the bar is only as long as the field is filled in; what's missing is the empty track */}
        <div className={`relative h-2.5 rounded-full bg-jj-gray-01 ${compact ? 'col-span-3 row-start-2' : ''}`}>
          <div className="flex h-full rounded-full overflow-hidden" style={{ width: `${Math.max(vals.length ? 1.5 : 0, (1 - share) * 100)}%` }}>
            {vals.slice(0, MIX.length).map(([v, n], i) => (
              <span key={String(v)} title={`${show(col, v)}: ${n.toLocaleString()} documents (${pctOf(n, total)})`}
                className="transition-opacity duration-150" style={{ flex: n, background: MIX[i], opacity: anySel && !isSel(ctx, col, v) ? 0.28 : 1 }} />
            ))}
            {other > 0 && <span title={`Other values: ${other.toLocaleString()} documents (${pctOf(other, total)})`}
              className="transition-opacity duration-150" style={{ flex: other, background: OTHER, opacity: anySel && !vals.slice(MIX.length).some(([v]) => isSel(ctx, col, v)) ? 0.28 : 1 }} />}
          </div>
          {blanks > 0 && <span className="absolute inset-y-0 right-0" style={{ width: `${share * 100}%` }} title={`Blank: ${blanks.toLocaleString()} documents (${pctOf(blanks, total)})`} />}
        </div>
        {!compact && (
          <div className="text-[12.5px] font-johnson-text text-jj-gray-08 truncate">
            {vals.length ? <>{isOdd(vals[0][0]) ? <OddValue v={vals[0][0]} /> : show(col, vals[0][0])}<span className="text-jj-gray-06 ml-1.5 tabular-nums">{pctOf(vals[0][1], total)}</span></> : <span className="text-jj-gray-05">Nothing to show</span>}
          </div>
        )}
        <BlankBadge share={share} />
        <Icon src={chevronRightIcon} tint="gray" className={`w-3.5 h-3.5 justify-self-end transition-transform ${open ? 'rotate-90' : ''}`} />
      </div>
      {open && (
        // wide screens: names start under the field's bar; the value bar (420px
        // at most) with its count and share sits centred in the row, equal
        // space either side
        <div className={compact ? 'mx-2.5 mb-2 pl-3 pr-3 pt-1 pb-3' : `grid ${PROFILE_GRID} gap-x-5 mx-2.5 mb-2 px-3 pt-1 pb-3`}>
          {vals.length ? (
            <>
              {[...vals.slice(0, 10), ...(blanks ? [[null, blanks]] : [])].map(([v, n], i) => {
                const isBlank = v === null;
                const sel = !isBlank && isSel(ctx, col, v);
                const swatch = (
                  <span className="relative w-2.5 h-2.5 flex-shrink-0 rounded-[3px]" style={{ background: isBlank ? 'transparent' : MIX[i] || OTHER, boxShadow: isBlank ? 'inset 0 0 0 1.5px #cbc4bc' : undefined }}>
                    {!isBlank && isOdd(v) && <OddIcon v={v} className="absolute right-full top-1/2 -translate-y-1/2 mr-1.5" />}
                  </span>
                );
                const name = (
                  <span className={`truncate ${isBlank ? 'text-jj-gray-06' : 'text-jj-gray-08'} ${sel ? 'font-bold' : ''}`}>
                    {isBlank ? 'Blank' : isOdd(v) ? <OddValue v={v} icon={false} /> : show(col, v)}
                  </span>
                );
                const bar = <span className="h-1.5 rounded-full bg-white overflow-hidden"><span className="block h-full rounded-full" style={{ width: `${Math.min(100, Math.max(2, (n / hi) * 100))}%`, background: isBlank ? '#d5cfc9' : MIX[i] || OTHER }} /></span>;
                const count = <span className="text-right tabular-nums font-bold text-jj-gray-08">{formatCompact(n)}</span>;
                const share = <span className="text-right tabular-nums text-jj-gray-06">{pctOf(n, total)}</span>;
                const common = {
                  key: isBlank ? '(blank)' : String(v), disabled: isBlank, onClick: () => ctx.toggleFilter(col, v),
                  title: isBlank ? `${n.toLocaleString()} documents with no ${label.toLowerCase()}` : `${show(col, v)}: ${n.toLocaleString()} documents (${pctOf(n, total)}). Click to ${sel ? 'remove the filter' : 'filter'}.`,
                };
                const look = `items-center h-8 rounded-lg text-left text-[12.5px] font-johnson-text ${isBlank ? 'cursor-default' : sel ? 'bg-jj-red/[.06]' : 'hover:bg-white'}`;
                return compact ? (
                  <button {...common} className={`w-full grid grid-cols-[10px_minmax(0,1fr)_minmax(28px,30%)_48px_38px] gap-2 px-2 ${look}`}>
                    {swatch}{name}{bar}{count}{share}
                  </button>
                ) : (
                  <button {...common} className={`col-start-2 col-span-3 grid grid-cols-[minmax(160px,1fr)_minmax(160px,420px)_100px_minmax(0,1fr)] gap-5 -mx-2 px-2 ${look}`}>
                    <span className="flex items-center gap-3 min-w-0">{swatch}{name}</span>
                    {bar}
                    <span className="grid grid-cols-[1fr_44px] gap-2">{count}{share}</span>
                  </button>
                );
              })}
              {vals.length > 10 && <div className={`pt-1 text-[11.5px] font-johnson-text text-jj-gray-06 ${compact ? 'px-2' : 'col-start-2 col-span-3'}`}>{(vals.length - 10).toLocaleString()} more values. Filter by them from the panel on the left.</div>}
            </>
          ) : (
            <div className={`text-[12.5px] font-johnson-text text-jj-gray-07 ${compact ? 'px-2' : 'col-start-2 col-span-3'}`}>Every document is blank for {label.toLowerCase()}.</div>
          )}
        </div>
      )}
    </>
  );
}


/* ---- artifacts x approval year heatmap ---- */

// J&J blue ramp, light to dark; cells pick a step by their share of the max
/* ---- bento tiles ---- */

const TILE = 'bg-white border border-jj-gray-02 rounded-[14px] shadow-[0_1px_3px_rgba(49,44,42,.05)]';

// last 24 months of approvals as a small line, so the 12-month number has a shape
function Sparkline({ values }) {
  if (values.length < 2) return null;
  const W = 96, H = 30, max = Math.max(...values, 1);
  const x = (i) => (i / (values.length - 1)) * W;
  const y = (n) => H - 3 - (n / max) * (H - 6);
  const d = values.map((n, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(n).toFixed(1)}`).join(' ');
  const half = Math.floor(values.length / 2);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-[96px] h-[30px]" aria-hidden="true">
      <defs>
        <linearGradient id="immbot-spark" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#eb1700" stopOpacity=".14" />
          <stop offset="1" stopColor="#eb1700" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* the last 12 months sit on a faint band */}
      <rect x={x(half)} y="0" width={W - x(half)} height={H} rx="4" fill="#eb1700" opacity=".04" />
      <path d={`${d} L${W} ${H} L0 ${H} Z`} fill="url(#immbot-spark)" />
      <path d={d} fill="none" stroke="#eb1700" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(values.length - 1)} cy={y(values[values.length - 1])} r="2.4" fill="#fff" stroke="#eb1700" strokeWidth="1.6" />
    </svg>
  );
}

function StatTile({ className = '', icon, label, value, sub, trend, extra, title }) {
  return (
    <div className={`${TILE} ${className} relative flex items-center px-5 py-4 transition-shadow hover:shadow-[0_6px_18px_rgba(49,44,42,.08)]`} title={title}>
      <div className="flex items-start gap-3 min-w-0 flex-1">
        <span className="relative flex items-center justify-center w-9 h-9 rounded-[10px] bg-white border border-jj-gray-02 flex-shrink-0">
          <span className="absolute inset-[3px] rounded-[7px] bg-jj-red/[.08]" />
          <Icon src={icon} tint="red" className="relative w-[16px] h-[16px]" />
        </span>
        <div className="min-w-0">
          <div className="text-[11.5px] font-johnson-text text-jj-gray-06 truncate">{label}</div>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="font-johnson-display font-bold text-[24px] leading-tight tabular-nums text-jj-gray-08">{value}</span>
            {trend}
          </div>
          <div className="text-[11px] font-johnson-text text-jj-gray-06 truncate">{sub}</div>
        </div>
      </div>
      {/* bottom-right, beside the number and date; the label above keeps the full width */}
      {extra && <div className="absolute right-4 bottom-3.5 pointer-events-none">{extra}</div>}
    </div>
  );
}

// a change against the period before, said plainly: neither up nor down is good or bad here
function TrendChip({ change }) {
  if (change == null) return null;
  const flat = change === 0;
  return (
    <span className="inline-flex items-center gap-0.5 px-1.5 h-[18px] rounded-full bg-jj-gray-01 text-[10.5px] font-johnson-text font-bold text-jj-gray-07 tabular-nums">
      {flat ? '±' : change > 0 ? '▲' : '▼'} {Math.abs(change)}%
    </span>
  );
}

// three stacked bars: status, latest version, revised. Status segments filter on click.
function StatusVersions({ ctx, statusSegs, statusTotal, docs, latest, versions }) {
  const tip = useChartTip();
  const bars = [
    { key: 'status', label: 'Status', col: 'A_STATUS', parts: statusSegs.map(x => [x.label, x.count, x.color]), total: statusTotal },
    docs ? { key: 'latest', label: 'Versions', parts: [['Latest version', latest, '#0f68b2'], ['Older versions', Math.max(docs - latest, 0), '#a39992']], total: docs } : null,
    versions.total ? { key: 'rev', label: 'Revisions', parts: [['Version 1.0', versions.total - versions.revised, '#d5cfc9'], ['Past version 1.0', versions.revised, '#ff6017']], total: versions.total } : null,
  ].filter(Boolean);
  return (
    <div className={`${TILE} ib-mix`}>
      <div className="flex items-center gap-3 px-5 pt-4 pb-2.5 flex-wrap">
        <div className="text-[14px] font-johnson-text font-bold text-jj-gray-08 whitespace-nowrap">Status &amp; versions</div>
        <div className="text-[11.5px] font-johnson-text text-jj-gray-06 min-w-0">{docs ? `Share of all ${docs.toLocaleString()} documents` : ''}</div>
      </div>
      <div className="ib-mix-bars px-5 pb-4">
        {bars.map(b => (
          <div key={b.key} className="min-w-0">
            <div className="flex items-center justify-between gap-3 text-[12px] font-johnson-text mb-1.5">
              <span className="font-bold text-jj-gray-08">{b.label}</span>
              <span className="flex items-center gap-3 text-[11.5px] text-jj-gray-06 flex-wrap justify-end min-w-0">
                {b.parts.filter(p => p[1] > 0).slice(0, 3).map(([l, n, c]) => (
                  <span key={l} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <span className="w-2 h-2 rounded-[2px]" style={{ background: c }} />{l} <b className="text-jj-gray-08 tabular-nums">{formatCompact(n)}</b>
                  </span>
                ))}
              </span>
            </div>
            <div className="flex h-2.5 rounded-full overflow-hidden bg-jj-gray-01 gap-[2px]">
              {b.parts.filter(p => p[1] > 0).map(([l, n, c]) => {
                const sel = b.col && isSel(ctx, b.col, l);
                return (
                  <span key={l} role={b.col ? 'button' : undefined} tabIndex={b.col ? 0 : undefined}
                    onClick={b.col ? () => ctx.toggleFilter(b.col, l) : undefined}
                    onKeyDown={b.col ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ctx.toggleFilter(b.col, l); } } : undefined}
                    aria-label={b.col ? `${l}: ${n.toLocaleString()} documents. Click to filter.` : undefined}
                    onMouseMove={(e) => tip.show(e, [{ label: b.label, header: true }, { label: l, value: n, color: c }, { label: 'Share', value: pctOf(n, b.total) }])}
                    onMouseLeave={tip.hide}
                    className={`block h-full transition-[filter] hover:brightness-95 ${b.col ? 'cursor-pointer' : ''} ${sel ? 'ring-2 ring-inset ring-white' : ''}`}
                    style={{ width: `${(n / (b.total || 1)) * 100}%`, background: c }} />
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {tip.node}
    </div>
  );
}

const HEAT = ['#eef4fa', '#d3e3f3', '#aecbe8', '#7fade0', '#4a8fcb', '#1f72bb', '#0f68b2', '#004685'];

function ArtifactHeatmap({ ctx, total, className = '' }) {
  const st = useScoped(ctx, 'immbot-art-years', '/chart/artifact-years');
  const [scale, setScale] = useState('row');
  const [boxRef, width] = useWidth();
  const tip = useChartTip();

  // placeholder dates (0001-01-01, year 1) are left out, as on the approvals chart
  const cells = (st.data?.rows || []).filter(([a, y]) => !blank(a) && Number(y) >= 1900);
  const allYears = [...new Set(cells.map(r => Number(r[1])).filter(Boolean))].sort((a, b) => a - b);
  // as many recent years as fit at ~44px a column; earlier ones fold into one column
  const labelW = width < 560 ? 130 : 220;
  const fit = Math.max(4, Math.min(12, Math.floor(((width || 900) - labelW - 72) / 44) - 1));
  const years = allYears.slice(-fit);
  const first = years[0];
  const hasEarlier = allYears.some(y => y < first);
  const cols = [...(hasEarlier ? ['earlier'] : []), ...years];

  // ranked by documents that have an approved date (what the cells count), so the
  // order, the cells and the Total agree; an artifact that's mostly undated
  // no longer takes a row with a handful of documents
  const dated = new Map();
  cells.forEach(([a, , n]) => dated.set(String(a), (dated.get(String(a)) || 0) + n));
  const ranked = [...dated.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
  const rows = ranked.map(([name]) => {
    const byCol = new Map();
    cells.forEach(([a, y, n]) => {
      if (String(a) !== String(name)) return;
      const k = Number(y) < first ? 'earlier' : Number(y);
      byCol.set(k, (byCol.get(k) || 0) + n);
    });
    const sum = [...byCol.values()].reduce((a, b) => a + b, 0);
    // the folded "earlier" column adds up many years, so it is left out of the shading scale
    const shown = years.map(y => byCol.get(y) || 0);
    return { name, byCol, sum, max: Math.max(1, ...shown), min: Math.min(...shown) };
  });
  const globalMax = Math.max(1, ...rows.flatMap(r => years.map(y => r.byCol.get(y) || 0)));
  const grid = { gridTemplateColumns: `${labelW}px repeat(${cols.length}, minmax(34px, 1fr)) 64px` };
  const colName = (c) => (c === 'earlier' ? `Before ${first}` : String(c));

  // the one thing worth saying out loud: which artifact grew most over the shown years
  const growth = rows.map(r => {
    const half = Math.floor(years.length / 2);
    const early = years.slice(0, half).reduce((a, y) => a + (r.byCol.get(y) || 0), 0);
    const late = years.slice(half).reduce((a, y) => a + (r.byCol.get(y) || 0), 0);
    return { name: r.name, early, late };
  }).filter(g => years.length >= 2 && g.late > 200).sort((a, b) => (b.late / Math.max(b.early, 1)) - (a.late / Math.max(a.early, 1)))[0];

  return (
    <Card className={`min-w-0 flex flex-col ${className}`}>
      <SectionHead title="Artifacts by approval year">
        <div className="flex bg-jj-gray-01 rounded-full p-[3px] gap-0.5" role="group" aria-label="Shade cells">
          {[['row', 'Within each artifact'], ['all', 'Across all']].map(([k, l]) => (
            <button key={k} onClick={() => setScale(k)} aria-pressed={scale === k}
              title={k === 'row' ? 'Each row runs from its quietest year (light) to its busiest (dark), so every artifact shows its own trend' : 'Every cell is shaded against the busiest cell in the grid, so sizes compare across artifacts'}
              className={`px-3 py-[4px] rounded-full text-[11.5px] font-johnson-text whitespace-nowrap transition-colors ${scale === k ? 'bg-white text-jj-red font-medium shadow-[0_1px_3px_rgba(49,44,42,.12)]' : 'text-jj-gray-07 hover:text-jj-gray-08'}`}>{l}</button>
          ))}
        </div>
        <SqlLink ctx={ctx} title="Artifacts by approval year" sql={st.data?.sql} />
      </SectionHead>
      <div className="px-5 pb-4 flex-1 flex flex-col" ref={boxRef}>
        {growth && (
          <div className="mb-3 rounded-xl px-3.5 py-2.5 text-[12.5px] font-johnson-text text-jj-gray-07" style={{ background: 'linear-gradient(90deg, rgba(15,104,178,.07), rgba(15,104,178,0))' }}>
            <b className="text-jj-gray-08">{String(growth.name)}</b> grew the most: {growth.late.toLocaleString()} documents in {years[Math.floor(years.length / 2)]}–{years[years.length - 1]} against {growth.early.toLocaleString()} in {years[0]}–{years[Math.floor(years.length / 2) - 1]}.
          </div>
        )}
        <Body st={{ ...st, data: st.data ? { rows: cells.length ? cells : [] } : null }} height={480} render={() => (
          <div className="overflow-x-auto flex-1 flex flex-col">
            <div className="min-w-max flex-1 flex flex-col">
              <div className="grid gap-[3px] items-end h-7 text-[10.5px] font-johnson-text text-jj-gray-05 tabular-nums" style={grid}>
                <span>Artifact</span>
                {cols.map(c => <span key={c} className="text-center whitespace-nowrap">{c === 'earlier' ? `<${String(first).slice(2)}` : `'${String(c).slice(2)}`}</span>)}
                <span className="text-right">Total</span>
              </div>
              {rows.map(r => {
                const sel = isSel(ctx, 'ARTIFACT_NAME', r.name);
                return (
                  // rows share the tile's height (34 to 52px each), so the grid ends where the tile does
                  <div key={String(r.name)} className="grid gap-[3px] items-center mt-[3px]" style={{ ...grid, flex: '1 1 34px', minHeight: 34, maxHeight: 52 }}>
                    <button onClick={() => ctx.toggleFilter('ARTIFACT_NAME', r.name)} title={`${r.name}. Click to ${sel ? 'remove the filter' : 'filter'}.`}
                      className={`text-left truncate pr-2 text-[12px] font-johnson-text rounded-md h-full px-1.5 -ml-1.5 ${sel ? 'text-jj-red font-bold bg-jj-red/[.06]' : 'text-jj-gray-08 hover:bg-jj-gray-01'}`}>{String(r.name)}</button>
                    {cols.map(c => {
                      const n = r.byCol.get(c) || 0;
                      const folded = c === 'earlier';
                      // per artifact: quietest year lightest, busiest darkest; across all: 0 to the grid's busiest cell
                      const t = !n || folded ? 0 : scale === 'row'
                        ? (r.max > r.min ? (n - r.min) / (r.max - r.min) : 1)
                        : Math.min(1, n / globalMax);
                      const step = Math.round(t * (HEAT.length - 1));
                      const bg = folded ? '#f1efed' : n ? HEAT[step] : '#faf9f8';
                      const dark = !folded && n > 0 && step >= 4;
                      return (
                        <div key={c}
                          onMouseMove={(e) => tip.show(e, [{ label: `${r.name}`, header: true }, { label: colName(c), value: n, color: bg }, { label: 'Share of this artifact', value: pctOf(n, r.sum) }])}
                          onMouseLeave={tip.hide}
                          className={`h-full rounded-[5px] grid place-items-center text-[10px] font-johnson-text tabular-nums transition-[filter] hover:brightness-95 ${n || folded ? '' : 'border border-dashed border-jj-gray-02'} ${dark ? 'text-white' : folded ? 'text-jj-gray-06' : 'text-jj-gray-07'} ${folded ? 'mr-1.5' : ''}`}
                          style={{ background: bg }}>
                          {width > 700 ? (n ? formatCompact(n) : folded ? '' : <span className="text-jj-gray-04" aria-label="none">–</span>) : ''}
                        </div>
                      );
                    })}
                    <span className="text-right text-[12px] font-johnson-text font-bold text-jj-gray-08 tabular-nums" title={`${r.sum.toLocaleString()} documents (${pctOf(r.sum, total)} of all)`}>{formatCompact(r.sum)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )} />
        <div className="flex items-center justify-between gap-4 flex-wrap mt-3 pt-2.5 border-t border-dashed border-jj-gray-03 text-[11.5px] font-johnson-text text-jj-gray-06">
          <span className="flex items-center gap-2">
            Fewer
            <span className="flex gap-[2px]" aria-hidden="true">{HEAT.map(c => <span key={c} className="w-4 h-2.5 rounded-[2px]" style={{ background: c }} />)}</span>
            More{scale === 'row' ? ' (per artifact)' : ''}
          </span>
          <span>{hasEarlier ? `Grey column: all years before ${first} added together. ` : ''}Top {rows.length} artifacts by documents with an approved date. Click a name to filter.</span>
        </div>
      </div>
      {tip.node}
    </Card>
  );
}

function ExploreView({ ctx }) {
  const overview = useScoped(ctx, 'immbot-overview', '/overview');
  const [dimension, setDimension] = useState('JJ_COMPOUND_ASSET');
  const ownRequest = !OVERVIEW_COLS.has(dimension);
  const dimChart = useScoped(ctx, 'immbot-by-dim', '/chart/facet', { column: dimension, limit: 15 }, ownRequest);
  const [granularity, setGranularity] = useState('year');
  const [openRows, setOpenRows] = useState(() => new Set());
  const [heroRef, heroWidth] = useWidth();
  // the hero lays out by its own width: side by side, stacked, or phone-sized
  const heroSmall = heroWidth > 0 && heroWidth < 540;
  const [dimRef, dimWidth] = useWidth();
  const [timeRef, timeSize] = useSize();
  const [profRef, profWidth] = useWidth();
  const profCompact = profWidth > 0 && profWidth < 820;

  const o = overview.data || {};
  const s = o.summary || {};
  const f = o.facets || {};
  const docs = s.documents;
  const loading = overview.loading && !overview.data;
  const dim = (v) => (loading && v == null ? '…' : v != null ? formatCompact(v) : '—');

  const status = splitBlanks(f.A_STATUS);
  const statusSegs = status.vals.map(([v, n], i) => ({ label: String(v), count: n, color: IMMBOT_STATUS_COLORS[v] || FALLBACK_COLORS[i % FALLBACK_COLORS.length] }));
  const approved = statusSegs.find(x => x.label === 'Approved')?.count || 0;

  const art = splitBlanks(f.ARTIFACT_NAME);
  const top5 = art.vals.slice(0, 5).reduce((a, r) => a + r[1], 0);
  const dimRows = ownRequest ? (dimChart.data?.rows || []) : (f[dimension] || []);
  const dimSplit = splitBlanks(dimRows);
  const dimSql = ownRequest ? dimChart.data?.sql : dimension === 'JJ_COMPOUND_ASSET' ? o.compound_sql : o.sql;

  const time = trimEarly(o.months || []);
  const series = bucketMonths(time.kept, granularity);
  const lastYear = yearOf(s.last_approved);
  const lastDate = s.last_approved ? new Date(s.last_approved).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : null;

  // the last 12 months of approvals in the data against the 12 before them
  const recent = (() => {
    const m = o.months || [];
    if (!m.length) return null;
    const end = new Date(m[m.length - 1][0]);
    const monthsAgo = (iso) => { const d = new Date(iso); return (end.getUTCFullYear() - d.getUTCFullYear()) * 12 + end.getUTCMonth() - d.getUTCMonth(); };
    let now = 0, before = 0;
    const spark = new Array(24).fill(0);
    m.forEach(([p, n]) => { const a = monthsAgo(p); if (a < 12) now += n; else if (a < 24) before += n; if (a < 24) spark[23 - a] += n; });
    const from = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1));
    const fmtM = (d) => d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    return { now, before, spark, change: before ? Math.round(((now - before) / before) * 100) : null, from: fmtM(from), to: fmtM(end) };
  })();
  const versions = (() => {
    const { vals, total } = splitBlanks(f.R_VERSION_LABEL);
    const revised = vals.filter(([v]) => !/^1(\.0+)?$/.test(String(v).trim())).reduce((a, r) => a + r[1], 0);
    return { revised, total };
  })();
  // fields with no values at all (blank on every document) are left out
  // fullest first (least blank), so the hatching builds up down the list;
  // ties go to the field whose top value holds the most
  const profile = PROFILE_FIELDS.filter(c => f[c]).map(c => ({ c, ...splitBlanks(f[c]) })).filter(p => p.vals.length)
    .sort((a, b) => (a.blanks / a.total) - (b.blanks / b.total) || (b.vals[0][1] / b.total) - (a.vals[0][1] / a.total));
  const toggleRow = (c) => setOpenRows(prev => { const n = new Set(prev); n.has(c) ? n.delete(c) : n.add(c); return n; });

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      {/* capped on very wide screens so rows stay readable edge to edge */}
      <div className="p-3 sm:p-5 flex flex-col gap-4 w-full max-w-[1840px] mx-auto">
        {overview.error && <ErrorBanner message={`Couldn't load IMMBOT: ${overview.error}`} onRetry={overview.retry} />}

        {/* Bento grid (index.css .ib-*): tiles on a 12-column grid that close as one
            block. Left of the heatmap, "Documents by" sits on the approvals chart,
            which grows to fill, so both columns always end on the same line. */}
        <div className="ib-wrap">
          <div className="ib-bento">
            {/* hero */}
            <section className={`${TILE} ib-hero relative overflow-hidden`}>
              <div className="absolute inset-0 pointer-events-none" style={{ background: 'radial-gradient(560px 240px at 0% 0%, rgba(235,23,0,.06), transparent 70%), radial-gradient(420px 220px at 100% 100%, rgba(15,104,178,.035), transparent 70%)' }} />
              <div ref={heroRef} className={`relative h-full flex min-w-0 ${heroSmall ? 'flex-col items-start gap-4 p-5' : 'items-center gap-7 px-7 py-6'}`}>
                <div className="relative flex-shrink-0">
                  {statusSegs.length
                    ? <HeroDonut segments={statusSegs} size={heroSmall ? 96 : 120} stroke={heroSmall ? 11 : 13} />
                    : <div className={`${heroSmall ? 'w-[96px] h-[96px] border-[11px]' : 'w-[120px] h-[120px] border-[13px]'} rounded-full border-jj-gray-01 ${loading ? 'animate-pulse' : ''}`} />}
                  <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                    <span className="font-johnson-display font-bold text-[22px] leading-none text-jj-gray-08 tabular-nums">{status.total ? pctOf(approved, status.total) : loading ? '…' : '—'}</span>
                    <span className="text-[11px] font-johnson-text text-jj-gray-06 mt-1">approved</span>
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-3">
                    <span className={`font-johnson-display font-bold leading-none tracking-[-.02em] text-jj-gray-08 tabular-nums ${heroSmall ? 'text-[36px]' : 'text-[50px]'}`} title={docs != null ? `${docs.toLocaleString()} unique documents` : undefined}>
                      {docs != null ? docs.toLocaleString() : loading ? '…' : '—'}
                    </span>
                    <SqlLink ctx={ctx} title="Overview" sql={o.sql} />
                  </div>
                  <div className="mt-2.5 text-[13.5px] font-johnson-text text-jj-gray-07 leading-relaxed max-w-[52ch]">
                    documents linked to <b className="text-jj-gray-08">{dim(s.products)} {s.products === 1 ? 'product' : 'products'}</b> across <b className="text-jj-gray-08">{dim(s.compounds)} {s.compounds === 1 ? 'compound' : 'compounds'}</b>
                    {lastDate ? <>, approved up to <b className="text-jj-gray-08">{lastDate}</b>.</> : '.'}
                  </div>
                  <div className="flex gap-2 mt-3.5 flex-wrap">
                    {statusSegs.map(x => {
                      const sel = isSel(ctx, 'A_STATUS', x.label);
                      return (
                        <button key={x.label} onClick={() => ctx.toggleFilter('A_STATUS', x.label)}
                          title={`${x.count.toLocaleString()} documents (${pctOf(x.count, status.total)}). Click to ${sel ? 'remove the filter' : 'filter'}.`}
                          className={`inline-flex items-center gap-2 h-8 pl-3 pr-3.5 rounded-full border bg-white text-[12.5px] font-johnson-text text-jj-gray-07 whitespace-nowrap transition-colors ${sel ? 'border-jj-red ring-[3px] ring-jj-red/10' : 'border-jj-gray-03 hover:border-jj-gray-05'}`}>
                          <span className="w-2 h-2 rounded-full" style={{ background: x.color }} />
                          {x.label}
                          <b className="text-jj-gray-08 tabular-nums">{formatCompact(x.count)}</b>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* four stat tiles */}
            <StatTile className="ib-tile ib-t1" icon={recordsIcon} label="Artifact types" value={dim(s.artifacts)} sub={art.total ? `Top 5 hold ${pctOf(top5, art.total)}` : ' '} />
            <StatTile className="ib-tile ib-t2" icon={checkIcon} label="Latest versions" value={dim(s.latest_documents)} sub={docs ? `${pctOf(s.latest_documents || 0, docs)} of documents` : ' '} />
            <StatTile className="ib-tile ib-t3" icon={calendarIcon} label="Approved, last 12 months" value={recent ? formatCompact(recent.now) : dim(null)}
              trend={<TrendChip change={recent?.change} />}
              sub={recent ? `${recent.from} – ${recent.to}` : ' '}
              extra={recent?.spark?.length > 1 ? <Sparkline values={recent.spark} /> : null}
              title={recent ? `${recent.now.toLocaleString()} documents approved ${recent.from} to ${recent.to}; ${recent.before.toLocaleString()} in the 12 months before` : undefined} />
            <StatTile className="ib-tile ib-t4" icon={editIcon} label="Revised documents" value={versions.total ? formatCompact(versions.revised) : dim(null)}
              sub={versions.total ? `${pctOf(versions.revised, versions.total)} are past version 1.0` : ' '}
              title="Documents whose version label is anything other than 1.0" />

            {/* documents by */}
            <section className={`${TILE} ib-dims flex flex-col`}>
              <SectionHead title="Documents by" lead={
                <JJSelect value={dimension} label="Group documents by"
                  options={FILTERS.map(x => ({ value: x.col, label: x.label }))}
                  onChange={v => { ctx.logInPage('immbot_dimension_change', `${ctx.label}: chart by ${v}`); setDimension(v); }} />
              }>
                <SqlLink ctx={ctx} title={`Documents by ${LABELS[dimension]}`} sql={dimSql} />
              </SectionHead>
              <div className="px-5 pb-4" ref={dimRef}>
                <Body st={ownRequest ? dimChart : { ...overview, data: overview.data ? { rows: dimSplit.vals } : null }} height={420}
                  render={() => <RankList ctx={ctx} col={dimension} rows={dimSplit.vals} total={dimSplit.total} colLabel={LABELS[dimension]} compact={dimWidth > 0 && dimWidth < 440} max={12} />} />
                <ListFoot shown={12} {...dimSplit} />
              </div>
            </section>

            {/* approvals: under "Documents by", growing to fill the column */}
            <section className={`${TILE} ib-time flex flex-col`}>
              <SectionHead title="Approvals over time" sub="Unique documents by approved date">
                <div className="flex bg-jj-gray-01 rounded-full p-[3px] gap-0.5">
                  {['month', 'quarter', 'year'].map(g => (
                    <button key={g} onClick={() => setGranularity(g)} aria-pressed={granularity === g}
                      className={`px-3 py-[4px] rounded-full text-[11.5px] font-johnson-text capitalize transition-colors ${granularity === g ? 'bg-white text-jj-red font-medium shadow-[0_1px_3px_rgba(49,44,42,.12)]' : 'text-jj-gray-07 hover:text-jj-gray-08'}`}>
                      {g}
                    </button>
                  ))}
                </div>
                <SqlLink ctx={ctx} title="Approvals over time" sql={o.sql} />
              </SectionHead>
              <div className="px-5 pb-4 pt-1 flex-1 flex flex-col">
                <div ref={timeRef} className="flex-1 min-h-[214px]">
                  <Body st={{ ...overview, data: overview.data ? { rows: series } : null }} height={190}
                    render={() => <ApprovalsChart rows={series} granularity={granularity} height={Math.max(190, Math.min(440, timeSize.h - 26))} />} />
                </div>
                <div className="flex justify-between gap-x-4 gap-y-1 flex-wrap mt-2 pt-2.5 border-t border-dashed border-jj-gray-03 text-[11.5px] font-johnson-text text-jj-gray-06">
                  <span>{time.earlyCount > 0 ? `${time.earlyCount.toLocaleString()} documents have outlier dates before ${time.start} (oldest ${time.oldest}) and are left off the chart.` : lastYear ? `Approvals from ${time.start} to ${lastYear}.` : ''}</span>
                  <span>Placeholder 0001-01-01 dates are excluded.</span>
                </div>
              </div>
            </section>

            <ArtifactHeatmap ctx={ctx} total={art.total} className="ib-heat" />

            <StatusVersions ctx={ctx} statusSegs={statusSegs} statusTotal={status.total} docs={docs || 0} latest={s.latest_documents || 0} versions={versions} />
          </div>
        </div>

        {/* field profile */}
        <Card className="flex-shrink-0 pb-2.5">
          <div ref={profRef}>
          <SectionHead title="Field profile" sub="What each field holds. The bar is as long as the field is filled in. Open a row to see its values and filter by them.">
            <SqlLink ctx={ctx} title="Field profile" sql={o.sql} />
          </SectionHead>
          {profCompact ? (
            <div className="grid grid-cols-[minmax(0,1fr)_auto_14px] gap-3 items-center h-8 mx-2.5 px-3 border-b border-jj-gray-02 text-[11px] font-johnson-text text-jj-gray-05">
              <span>Field and mix of values</span><span className="text-right">Blank</span><span />
            </div>
          ) : (
            <div className={`grid ${PROFILE_GRID} gap-5 items-center h-8 mx-2.5 px-3 border-b border-jj-gray-02 text-[11px] font-johnson-text text-jj-gray-05`}>
              <span>Field</span><span>Mix of values</span><span>Most common</span><span className="text-right">Blank</span><span />
            </div>
          )}
          <div className="pt-1.5">
            {loading ? <ChartSkeleton height={200} /> : profile.map(p => (
              <ProfileRow key={p.c} ctx={ctx} col={p.c} rows={f[p.c]} open={openRows.has(p.c)} onToggle={() => toggleRow(p.c)} compact={profCompact} />
            ))}
          </div>
          </div>
        </Card>
      </div>
    </div>
  );
}

/* ------------------------------ document panel ------------------------------ */

function detailValue(col, v) {
  if (blank(v)) return <span className="text-jj-gray-05 italic">blank</span>;
  if (col === 'APPROVED_DATE') {
    const d = new Date(v);
    return isNaN(d) ? String(v) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  if (col === 'I_LATEST_FLAG') return String(v) === '1' ? 'Yes' : 'No';
  return renderCell(col, v);
}

// Chunks come from a separate, very large table (file_name = r_object_id + '.pdf'),
// so they are only fetched when the Chunks tab is opened. They're shown as a
// reading view of the document: one column grouped by section, page and chunk
// numbers in the margin, and a ribbon across the top mapping every chunk.

const CHUNK_PAGE = 100;
const COLLAPSE_CHARS = 700;
const COLLAPSE_TABLE_ROWS = 8;

// what a chunk mostly is, for the ribbon and the rule beside its text
const CHUNK_KINDS = {
  table: { label: 'Table', color: '#0f68b2' },
  chart: { label: 'Chart', color: '#ff6017' },
  image: { label: 'Figure', color: '#8c3bbb' },
  text: { label: 'Text', color: '#cbc4bc' },
};

function chunkKind(c) {
  const types = (c.CONTENT_TYPES || []).map(t => String(t).toLowerCase());
  if (types.includes('table')) return 'table';
  if (types.includes('chart')) return 'chart';
  if (types.some(t => t === 'image' || t === 'figure' || t === 'picture')) return 'image';
  return 'text';
}

function pageLabel(c) {
  if (c.PAGE_START == null) return null;
  return c.PAGE_END != null && c.PAGE_END !== c.PAGE_START ? `pp. ${c.PAGE_START}–${c.PAGE_END}` : `p. ${c.PAGE_START}`;
}

const isTableLine = (line) => /^\s*\|.*\|\s*$/.test(line);
const isRuleRow = (cells) => cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c) || c === '');

// Extracted text is plain lines, with tables as | a | b | rows. Turn it into
// paragraphs and real tables; drop the [TABLE] markers the extractor leaves.
function chunkBlocks(text) {
  const blocks = [];
  let para = [];
  let rows = [];
  const flushPara = () => {
    const t = para.join('\n').replace(/^\n+|\n+$/g, '');
    if (t) blocks.push({ type: 'p', text: t });
    para = [];
  };
  const flushTable = () => {
    if (rows.length) blocks.push({ type: 'table', rows });
    rows = [];
  };
  for (const line of String(text || '').split('\n')) {
    if (/^\s*\[\/?TABLE\]\s*$/i.test(line)) { flushPara(); flushTable(); continue; }
    if (isTableLine(line)) {
      flushPara();
      const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      if (!isRuleRow(cells)) rows.push(cells);
    } else {
      flushTable();
      para.push(line);
    }
  }
  flushPara();
  flushTable();
  return blocks;
}

function Highlight({ text, needle }) {
  if (!needle) return text;
  const lower = text.toLowerCase();
  const out = [];
  let at = 0;
  for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, at)) {
    if (i > at) out.push(text.slice(at, i));
    out.push(<mark key={i} className="bg-jj-yellow-01 text-inherit rounded-[2px] px-px">{text.slice(i, i + needle.length)}</mark>);
    at = i + needle.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function ChunkBody({ blocks, needle }) {
  return blocks.map((b, i) => (b.type === 'table' ? (
    <div key={i} className="clear-right my-2 overflow-x-auto rounded-md border border-jj-gray-02">
      <table className="w-full text-[11.5px] font-johnson-text border-collapse">
        <tbody>
          {b.rows.map((r, ri) => (
            <tr key={ri} className={ri === 0 ? 'bg-[#f7f6f4] text-jj-gray-08 font-medium' : 'border-t border-jj-gray-02 text-jj-gray-07'}>
              {r.map((cell, ci) => <td key={ci} className="px-2 py-1 align-top">{cell ? <Highlight text={cell} needle={needle} /> : null}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p key={i} className="m-0 mb-2 last:mb-0 whitespace-pre-wrap break-words text-[12.5px] leading-[1.65] text-jj-gray-08">
      <Highlight text={b.text} needle={needle} />
    </p>
  )));
}

function ExpandButton({ open, words, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-expanded={open}
      className="group inline-flex items-center gap-1.5 pl-3 pr-3.5 py-1.5 rounded-full bg-white border border-jj-gray-03 shadow-[0_1px_3px_rgba(49,44,42,.10)] text-[11.5px] font-johnson-text text-jj-gray-08 hover:border-jj-blue-03 hover:text-jj-blue-03 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-jj-blue-03 transition-colors">
      <Icon src={chevronRightIcon} alt="" tint="ink" className={`w-3 h-3 transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} />
      {open ? 'Show less' : 'Show full chunk'}
      {!open && <span className="text-jj-gray-05 tabular-nums group-hover:text-jj-blue-03">{words.toLocaleString()} {words === 1 ? 'word' : 'words'}</span>}
    </button>
  );
}

function ChunkEntry({ c, needle, showHeading, flash }) {
  const [open, setOpen] = useState(false);
  const text = String(c.CHUNK_TEXT || '');
  const blocks = useMemo(() => chunkBlocks(text), [text]);
  const tableRows = blocks.reduce((n, b) => n + (b.type === 'table' ? b.rows.length : 0), 0);
  const long = text.length > COLLAPSE_CHARS || tableRows > COLLAPSE_TABLE_ROWS;
  // while searching every hit is shown whole, so the highlight is never cut off
  const collapsed = long && !open && !needle;
  const words = useMemo(() => (text.match(/\S+/g) || []).length, [text]);
  const itemRef = useRef(null);
  const kind = CHUNK_KINDS[chunkKind(c)];
  const page = pageLabel(c);
  const number = c.CHUNK_INDEX != null ? Number(c.CHUNK_INDEX) + 1 : null;

  return (
    <li ref={itemRef} id={`chunk-${c.CHUNK_ID}`} className="list-none scroll-mt-3">
      {showHeading && !blank(c.SECTION_TITLE) && (
        <h4 className="m-0 mt-6 first:mt-1 mb-2 pl-[14px] font-johnson-display font-bold text-[14px] leading-snug text-jj-gray-08 break-words">
          <Highlight text={String(c.SECTION_TITLE)} needle={needle} />
        </h4>
      )}
      <div className={`border-l-2 pl-3 py-0.5 rounded-r-md transition-colors duration-700 ${flash ? 'bg-[#fdf6cf]' : 'bg-transparent'}`}
        style={{ borderColor: kind.color }}>
          <div className={collapsed ? 'relative max-h-[168px] overflow-hidden' : ''}>
            {/* page and chunk number tucked top-right; the text keeps the full width */}
            {(page || number != null) && (
              <span className="float-right ml-3 mb-1 pt-[3px] text-[10.5px] font-johnson-text tabular-nums text-jj-gray-05 whitespace-nowrap"
                title={`${page ? `${page.replace('pp.', 'Pages').replace('p.', 'Page')}, ` : ''}chunk ${number ?? '?'}${c.CHUNK_TOTAL != null ? ` of ${c.CHUNK_TOTAL}` : ''}${blank(c.CHUNK_LEVEL) ? '' : ` (${c.CHUNK_LEVEL})`}`}>
                {page && <span className="text-jj-gray-06">{page}</span>}{number != null && <span className={page ? 'ml-2' : ''}>#{number}</span>}
              </span>
            )}
            <ChunkBody blocks={blocks} needle={needle} />
            {collapsed && (
              // the button sits on the fade, where the cut-off text ends
              <div className="absolute inset-x-0 bottom-0 h-20 flex items-end justify-center pb-1.5 bg-gradient-to-t from-white via-white/85 to-transparent">
                <ExpandButton open={false} words={words} onClick={() => setOpen(true)} />
              </div>
            )}
          </div>
          {long && !needle && open && (
            <div className="flex justify-center mt-2">
              <ExpandButton open words={words} onClick={() => {
                setOpen(false);
                // folding a long chunk can leave you far below it; bring its top back
                const top = itemRef.current?.getBoundingClientRect().top;
                if (top != null && top < 0) itemRef.current.scrollIntoView?.({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
              }} />
            </div>
          )}
      </div>
    </li>
  );
}

// One tick per chunk, coloured by what it holds. Hover reads out where you are,
// a click jumps there; while searching, chunks without a hit fade back.
function ChunkRibbon({ chunks, matchIds, onJump }) {
  const [hover, setHover] = useState(null);
  const n = chunks.length;
  const kinds = useMemo(() => chunks.map(chunkKind), [chunks]);
  const present = Object.keys(CHUNK_KINDS).filter(k => kinds.includes(k));
  const first = chunks[0], last = chunks[n - 1];
  const span = first?.PAGE_START != null && last ? `Pages ${first.PAGE_START}–${last.PAGE_END ?? last.PAGE_START}` : null;
  const at = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (!r.width) return 0;
    return Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * n)));
  };
  const hovered = hover != null ? chunks[hover] : null;

  return (
    <div className="mb-4">
      <svg role="img" aria-label={`Map of ${n.toLocaleString()} chunks${span ? `, ${span.toLowerCase()}` : ''}`}
        viewBox={`0 0 ${n} 1`} preserveAspectRatio="none"
        className="block w-full h-7 rounded-md bg-jj-gray-01 cursor-pointer"
        onMouseMove={e => setHover(at(e))} onMouseLeave={() => setHover(null)} onClick={e => onJump(at(e))}>
        {chunks.map((c, i) => (
          <rect key={c.CHUNK_ID} x={i} y={0} width={1} height={1} fill={CHUNK_KINDS[kinds[i]].color}
            opacity={matchIds && !matchIds.has(c.CHUNK_ID) ? 0.15 : 1} shapeRendering="crispEdges" />
        ))}
        {hover != null && <rect x={hover} y={0} width={Math.max(1, n / 160)} height={1} fill="#312c2a" />}
      </svg>
      <div className="flex items-center gap-3 mt-1.5 text-[11px] font-johnson-text text-jj-gray-06 flex-wrap">
        {present.map(k => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-sm" style={{ background: CHUNK_KINDS[k].color }} />{CHUNK_KINDS[k].label}
          </span>
        ))}
        <span className="ml-auto tabular-nums text-jj-gray-07">
          {hovered
            ? `Chunk ${Number(hovered.CHUNK_INDEX) + 1}${pageLabel(hovered) ? `, ${pageLabel(hovered)}` : ''}${blank(hovered.SECTION_TITLE) ? '' : `: ${String(hovered.SECTION_TITLE).slice(0, 40)}`}`
            : span}
        </span>
      </div>
    </div>
  );
}

function ChunksSkeleton() {
  return (
    <div className="px-5 pt-4" aria-busy="true" aria-label="Loading chunks">
      <div className="h-3 w-40 rounded bg-jj-gray-01 animate-pulse mb-6" />
      {[0, 1, 2].map(i => (
        <div key={i} className="border-l-2 border-jj-gray-02 pl-3 space-y-2 mb-6">
          <div className="h-3.5 w-2/5 rounded bg-jj-gray-02 animate-pulse" />
          <div className="h-3 w-full rounded bg-jj-gray-01 animate-pulse" />
          <div className="h-3 w-11/12 rounded bg-jj-gray-01 animate-pulse" />
          <div className="h-3 w-3/4 rounded bg-jj-gray-01 animate-pulse" />
        </div>
      ))}
    </div>
  );
}

// Compact search for the drawer's tab row: a magnifier that opens into a small
// box. Stays open while it holds text; Escape clears it without closing the panel.
export function ChunkSearch({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const inputRef = useRef(null);
  const shown = open || value !== '';
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  if (!shown) {
    return (
      <button type="button" onClick={() => setOpen(true)} title="Search in chunks" aria-label="Search in chunks"
        className="p-1.5 rounded-lg hover:bg-jj-gray-01 flex-shrink-0">
        <Icon src={searchIcon} alt="" tint="ink" className="w-4 h-4" />
      </button>
    );
  }
  return (
    <div className="relative flex items-center w-[170px] max-w-full flex-shrink-0">
      <Icon src={searchIcon} alt="" tint="ink" className="w-3.5 h-3.5 absolute left-2 pointer-events-none opacity-60" />
      <input ref={inputRef} type="search" value={value} aria-label="Search in chunks" placeholder="Search chunks…"
        onChange={e => onChange(e.target.value)}
        onBlur={() => { if (!value) setOpen(false); }}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onChange('');
            setOpen(false);
          }
        }}
        className="w-full pl-7 pr-2 py-[5px] text-[11.5px] font-johnson-text border border-jj-gray-03 rounded-full focus:outline-none focus:border-jj-blue-03" />
    </div>
  );
}

export function ImmbotChunks({ api, docId, query = '' }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [limit, setLimit] = useState(CHUNK_PAGE);
  const [mapOpen, setMapOpen] = useState(false);
  const [flashId, setFlashId] = useState(null);
  const [jumpTo, setJumpTo] = useState(null);
  const deferredQuery = useDeferredValue(query);

  useEffect(() => {
    const abort = new AbortController();
    setError(null);
    setData(null);
    setLimit(CHUNK_PAGE);
    fetchJson(`${api}/chunks?doc_id=${encodeURIComponent(docId)}`, { signal: abort.signal })
      .then(d => { if (!abort.signal.aborted) setData(d); })
      .catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [api, docId, attempt]);

  // a new search starts from the first page
  useEffect(() => { setLimit(CHUNK_PAGE); }, [deferredQuery]);

  const all = useMemo(() => data?.chunks || [], [data]);
  // the same file ingested more than once comes back under several doc_ids;
  // show only the fullest copy so chunks aren't repeated
  const chunks = useMemo(() => {
    const by = new Map();
    all.forEach(c => { const k = c.DOC_ID ?? ''; if (!by.has(k)) by.set(k, []); by.get(k).push(c); });
    return [...by.values()].sort((a, b) => b.length - a.length)[0] || [];
  }, [all]);
  const needle = deferredQuery.trim().toLowerCase();
  const matched = useMemo(
    () => (needle ? chunks.filter(c => `${c.SECTION_TITLE || ''}\n${c.CHUNK_TEXT || ''}`.toLowerCase().includes(needle)) : chunks),
    [chunks, needle],
  );
  const matchIds = useMemo(() => (needle ? new Set(matched.map(c => c.CHUNK_ID)) : null), [needle, matched]);

  // after a jump the target is rendered; bring it into view and mark it briefly
  useEffect(() => {
    if (!jumpTo) return undefined;
    const node = document.getElementById(`chunk-${jumpTo}`);
    if (!node) return undefined;
    // the portal's own Reduce motion setting, not the OS one (see utils/motion)
    node.scrollIntoView?.({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
    setFlashId(jumpTo);
    setJumpTo(null);
    const t = setTimeout(() => setFlashId(null), 1400);
    return () => clearTimeout(t);
  }, [jumpTo, limit]);

  if (error) return <div className="p-4"><ErrorBanner message={error} onRetry={() => setAttempt(a => a + 1)} /></div>;
  if (!data) return <ChunksSkeleton />;

  if (!all.length) {
    return (
      <div role="tabpanel" aria-label="Chunks" className="px-5 py-12 text-center font-johnson-text">
        <div className="text-[13px] text-jj-gray-08">This document hasn't been chunked yet</div>
        <div className="text-[11.5px] text-jj-gray-06 mt-1">Nothing in the chunks table for {data.file_name}.</div>
      </div>
    );
  }

  const shown = matched.slice(0, limit);
  const onJump = (i) => {
    const target = chunks[i];
    if (!target || (matchIds && !matchIds.has(target.CHUNK_ID))) return;
    const pos = matched.indexOf(target);
    if (pos === -1) return;
    if (pos >= limit) setLimit(Math.ceil((pos + 1) / CHUNK_PAGE) * CHUNK_PAGE);
    setJumpTo(target.CHUNK_ID);
  };
  const pages = chunks.length ? chunks.reduce((m, c) => Math.max(m, c.PAGE_END ?? c.PAGE_START ?? 0), 0) : 0;

  return (
    <div role="tabpanel" aria-label="Chunks" className="px-5 pt-4 pb-8">
      <button type="button" onClick={() => setMapOpen(o => !o)} aria-expanded={mapOpen} aria-controls="chunk-map"
        className="flex items-center gap-1.5 mb-2 -ml-1 px-1 min-h-[32px] rounded text-[11.5px] font-johnson-text text-jj-gray-06 hover:text-jj-gray-08 tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-jj-blue-03">
        <Icon src={chevronRightIcon} alt="" tint="ink" className={`w-3 h-3 transition-transform ${mapOpen ? 'rotate-90' : ''}`} />
        <span aria-live="polite">
          {needle
            ? `${matched.length.toLocaleString()} of ${chunks.length.toLocaleString()} chunks match`
            : `${chunks.length.toLocaleString()} chunks${pages ? ` across ${pages.toLocaleString()} pages` : ''}`}
        </span>
        <span className="text-jj-gray-05">{mapOpen ? 'Hide map' : 'Show map'}</span>
      </button>

      {mapOpen && <div id="chunk-map"><ChunkRibbon chunks={chunks} matchIds={matchIds} onJump={onJump} /></div>}

      {data.truncated && (
        <div className="mb-4 text-[11.5px] font-johnson-text text-jj-gray-07 bg-jj-gray-01 rounded-lg px-3 py-2">
          Showing the first {all.length.toLocaleString()} chunks of this document.
        </div>
      )}

      {matched.length === 0 ? (
        <div className="text-center py-8 font-johnson-text">
          <div className="text-[12.5px] text-jj-gray-08">No chunks match "{deferredQuery.trim()}"</div>
          <div className="text-[11.5px] text-jj-gray-06 mt-1">Try a shorter word, or clear the search.</div>
        </div>
      ) : (
        <ol className="m-0 p-0 flex flex-col gap-3">
          {shown.map((c, i) => {
            const prev = shown[i - 1];
            return (
              <ChunkEntry key={c.CHUNK_ID} c={c} needle={needle} flash={flashId === c.CHUNK_ID}
                showHeading={!prev || prev.SECTION_TITLE !== c.SECTION_TITLE} />
            );
          })}
        </ol>
      )}
      {matched.length > shown.length && (
        <button onClick={() => setLimit(l => l + CHUNK_PAGE)}
          className="mt-5 ml-[14px] px-4 py-1.5 text-[11.5px] font-johnson-text text-jj-blue-03 border border-jj-gray-03 rounded-full hover:bg-jj-gray-01">
          Show {Math.min(CHUNK_PAGE, matched.length - shown.length).toLocaleString()} more
          <span className="text-jj-gray-05 tabular-nums"> of {(matched.length - shown.length).toLocaleString()} left</span>
        </button>
      )}
    </div>
  );
}

function ImmbotDrawer({ api, metaFields, docId, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('details');
  const [chunkQuery, setChunkQuery] = useState('');

  const [attempt, setAttempt] = useState(0);
  const load = useCallback(() => setAttempt(a => a + 1), []);
  const closeRef = useRef(null);
  // a slower answer for the previous document never lands on this one
  useEffect(() => {
    const abort = new AbortController();
    setError(null);
    setData(null);
    setTab('details');
    setChunkQuery('');
    fetchJson(`${api}/document?doc_id=${encodeURIComponent(docId)}`, { signal: abort.signal })
      .then(d => { if (!abort.signal.aborted) setData(d); })
      .catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [api, docId, attempt]);

  // keyboard focus moves into the panel, and back to where it was on close
  useEffect(() => {
    const before = document.activeElement;
    closeRef.current?.focus();
    return () => { if (before && typeof before.focus === 'function' && document.contains(before)) before.focus(); };
  }, []);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const doc = data?.document || {};
  const products = data?.products || [];
  const fields = [...metaFields.filter(f => f in doc), ...Object.keys(doc).filter(f => !metaFields.includes(f) && f !== 'OBJECT_NAME')];

  return ReactDOM.createPortal(
    <div className="jj-ui fixed inset-0 z-50 flex justify-end bg-black/30" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={`Document ${doc.OBJECT_NAME || docId}`}
        className="w-full max-w-[960px] h-full bg-white shadow-2xl flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex-shrink-0 px-5 py-4 border-b border-jj-gray-02 flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <div className="text-[10.5px] font-johnson-text uppercase tracking-wider text-jj-gray-06">Document</div>
            <h3 className="font-johnson-display font-bold text-[17px] text-jj-gray-08 break-words">{doc.OBJECT_NAME || docId}</h3>
            {!blank(doc.JJ_TITLE) && <div className="text-xs font-johnson-text text-jj-gray-07 mt-1 break-words">{doc.JJ_TITLE}</div>}
            <div className="flex items-center gap-2 mt-2 flex-wrap">
              {!blank(doc.A_STATUS) && <Pill value={doc.A_STATUS} color={STATUS_COLORS[doc.A_STATUS] || '#6e6259'} />}
              {!blank(doc.EDMS_NUMBER) && <span className="text-[11px] font-johnson-text font-medium text-jj-gray-08">{doc.EDMS_NUMBER}</span>}
              {!blank(doc.R_VERSION_LABEL) && <span className="text-[11px] font-johnson-text text-jj-gray-07">v{doc.R_VERSION_LABEL}</span>}
              {!blank(doc.DOMAIN) && <span className="text-[11px] font-johnson-text text-jj-gray-05">{doc.DOMAIN}</span>}
              {doc.HAS_CHUNKS === 'Yes' && <span className="text-[11px] font-johnson-text px-1.5 py-px rounded bg-[#eef4fa] text-jj-blue-03">Has chunks</span>}
            </div>
            {data && (
              // the chunk search sits right of the tabs and wraps below only when there's no room
              <div className="flex flex-wrap items-center gap-2 mt-3">
              <div role="tablist" aria-label="Document sections" className="inline-flex bg-[#ece9e6] rounded-full p-[3px] gap-0.5">
                {[{ id: 'details', label: 'Details' }, { id: 'products', label: 'Product links', count: products.length }, { id: 'chunks', label: 'Chunks' }].map(t => (
                  <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
                    className={`px-3.5 py-[5px] rounded-full text-[11.5px] font-johnson-text ${tab === t.id ? 'bg-white text-jj-red font-medium shadow-[0_1px_3px_rgba(49,44,42,.12)]' : 'text-jj-gray-07 hover:text-jj-gray-08'}`}>
                    {t.label}{t.count != null && <span className={`ml-1.5 tabular-nums ${tab === t.id ? 'text-jj-gray-06' : 'text-jj-gray-05'}`}>{t.count}</span>}
                  </button>
                ))}
              </div>
              {tab === 'chunks' && <div className="ml-auto"><ChunkSearch value={chunkQuery} onChange={setChunkQuery} /></div>}
              </div>
            )}
          </div>
          <button ref={closeRef} onClick={onClose} title="Close (Esc)" aria-label="Close" className="flex-shrink-0 p-1.5 rounded-lg hover:bg-jj-gray-01"><Icon src={closeIcon} alt="" tint="ink" className="w-4 h-4" /></button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {error && <div className="p-4"><ErrorBanner message={error} onRetry={load} /></div>}
          {!data && !error && <div className="py-16"><LoadingSpinner /></div>}
          {data && tab === 'details' && (
              <dl role="tabpanel" aria-label="Details" className="px-5 pt-2 pb-4 m-0">
                {fields.map(f => (
                  <div key={f} className="grid grid-cols-[38%_62%] text-xs font-johnson-text border-b border-jj-gray-01 last:border-0 py-2">
                    <dt className="text-jj-gray-06 pr-3" title={f}>{COLUMN_LABELS[f] || f}</dt>
                    <dd className="m-0 text-jj-gray-08 break-words">{detailValue(f, doc[f])}</dd>
                  </div>
                ))}
              </dl>
          )}
          {data && tab === 'chunks' && <ImmbotChunks key={docId} api={api} docId={docId} query={chunkQuery} />}
          {data && tab === 'products' && (
              <div role="tabpanel" aria-label="Product links" className="px-5 pt-2 pb-6">
                <table className="w-full text-xs font-johnson-text">
                  <thead>
                    <tr className="text-left text-[10.5px] uppercase tracking-wider text-jj-gray-06 border-b border-jj-gray-02">
                      <th className="py-2 pr-2 font-bold">Product code</th>
                      <th className="py-2 font-bold">Product</th>
                    </tr>
                  </thead>
                  <tbody>
                    {products.map((p, i) => (
                      <tr key={`${p.PRODUCT_CODE}-${i}`} className="border-b border-jj-gray-01 last:border-0">
                        <td className="py-2 pr-2 text-jj-gray-08 break-words">{renderCell('PRODUCT_CODE', p.PRODUCT_CODE)}</td>
                        <td className="py-2 text-jj-gray-07">{renderCell('JJ_PROD_DISP_NAME', p.JJ_PROD_DISP_NAME)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------ config ------------------------------ */

const IMMBOT_CONFIG = {
  apiPath: '/api/immbot',
  label: 'IMMBOT',
  logKey: 'immbot',
  filters: FILTERS,
  searches: SEARCHES,
  docTableOrder: DOC_TABLE_ORDER,
  chunkTableOrder: DOC_TABLE_ORDER,
  metaFields: META_FIELDS,
  defaultDimension: null,
  defaultLevels: ['JJ_COMPOUND_ASSET', 'DOMAIN', 'ARTIFACT_NAME'],
  chunks: false,
  distinctRows: true,
  idCol: 'R_OBJECT_ID',
  nameCol: 'OBJECT_NAME',
  columnLabels: COLUMN_LABELS,
  cascadingFacets: true,
  views: { explore: ExploreView },
  Drawer: ImmbotDrawer,
};

export default function ImmbotExplorer(props) {
  return <ChunkExplorer config={IMMBOT_CONFIG} {...props} />;
}
