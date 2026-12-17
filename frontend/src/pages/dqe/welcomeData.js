import { useEffect, useState } from 'react';
import { apiJson } from '../../utils/apiClient';

/*
 * Real figures for the welcome screen, from GET /dq/welcome: headline numbers
 * per suite and a handful of real tables and rules from the latest runs. The
 * server only sends suites this person can open; a section it couldn't read
 * comes back null and the screen simply goes without it.
 */

const REFRESH_MS = 5 * 60_000;
// A cold server can take longer than its time box on the first call; it says
// which sections are still on their way, and those land a few seconds later.
const PENDING_RETRY_MS = 5_000;
const PENDING_TRIES = 6;

/** undefined while the first answer is on its way, null when there is none, else the figures. */
export function useWelcomeData() {
  const [data, setData] = useState(undefined);
  useEffect(() => {
    let alive = true;
    let timer;
    let tries = 0;
    const load = () => {
      let wait = REFRESH_MS;
      apiJson('/dq/welcome')
        .then((d) => {
          if (!alive || !d || typeof d !== 'object') return;
          // keep what we already have for a section that is still on its way
          setData((prev) => {
            if (!prev) return d;
            const next = { ...d };
            for (const k of d.pending || []) if (next[k] == null && prev[k]) next[k] = prev[k];
            return next;
          });
          if (d.pending?.length && tries++ < PENDING_TRIES) wait = PENDING_RETRY_MS;
          else {
            tries = 0;
            // given up for now: stop showing those sections as on their way
            if (d.pending?.length) setData((prev) => (prev ? { ...prev, pending: undefined } : prev));
          }
        })
        .catch(() => { if (alive) setData((d) => (d === undefined ? null : d)); /* keeps sample rows */ })
        .finally(() => {
          clearTimeout(timer);
          if (alive) timer = setTimeout(load, wait);
        });
    };
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  return data;
}

const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
const compactFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
// record cells hold about seven characters: 99,999 stays whole, bigger counts go 123.4K / 12.3M
const short = (n) => (n == null ? '–' : Math.abs(n) < 100_000 ? fmt(n) : compactFmt.format(n));
const pct = (p) => (p == null ? '–' : `${Math.round(Number(p) * 10) / 10}%`);
const PENDING = '···';

/** PASS / PASSED → ok, WARN / WARNING → warn, anything else (FAIL, CRITICAL, ERROR) → bad. */
export function verdict(status, passPct) {
  const s = String(status || '').toUpperCase();
  if (s.startsWith('PASS')) return 'ok';
  if (s.startsWith('WARN')) return 'warn';
  if (s) return 'bad';
  if (passPct == null) return 'warn';
  return passPct >= 95 ? 'ok' : passPct >= 80 ? 'warn' : 'bad';
}

/*
 * Records for the gate. Each card shows an id and two values; c1 flips from what
 * went in to the result as the record clears the gate, c2 is context.
 *   IT Checks          TABLE      source rows → Snowflake rows   match / −13
 *   Business rules     RULE       ··· → pass rate                dataset
 *   IND/CTA            RULE       ··· → open issues              open
 *   Safety             RULE       ··· → pass rate                domain
 */
export function toRecords(data) {
  if (!data) return [];
  const out = [];
  for (const t of data.it?.sample || []) {
    const diff = t.source != null && t.target != null ? t.target - t.source : null;
    out.push({
      id: t.name, suite: 'IT_Checks', verdict: verdict(t.status),
      c1: [short(t.source), short(t.target)],
      c2: ['rows', diff === 0 ? 'match' : diff == null ? '–' : `${diff > 0 ? '+' : '−'}${short(Math.abs(diff))}`],
    });
  }
  for (const r of data.bdc?.sample || []) {
    out.push({ id: r.name, suite: 'Business_defined_checks', verdict: verdict(r.status, r.pass), c1: [PENDING, pct(r.pass)], c2: [r.dataset || 'rule', r.dataset || 'rule'] });
  }
  for (const r of data.ind?.sample || []) {
    out.push({ id: r.name, suite: 'IND_CTA_DQ', verdict: r.open ? 'warn' : 'ok', c1: [PENDING, short(r.open)], c2: ['open', 'open'] });
  }
  for (const r of data.safety?.sample || []) {
    out.push({ id: r.name, suite: 'Safety_DQ', verdict: verdict(r.status, r.pass), c1: [PENDING, pct(r.pass)], c2: [r.domain || 'rule', r.domain || 'rule'] });
  }
  return out;
}

const SECTION = { IT_Checks: 'it', Business_defined_checks: 'bdc', IND_CTA_DQ: 'ind', Safety_DQ: 'safety' };

/** Suites whose figure is still on its way: all of them before the first answer, then any the server marked pending. */
export function loadingSuites(data) {
  if (data === undefined) return new Set(Object.keys(SECTION));
  const pending = data?.pending || [];
  return new Set(Object.keys(SECTION).filter((s) => pending.includes(SECTION[s])));
}

/** The figure each suite card shows; a suite without one is left out. */
export function suiteStats(data) {
  if (!data) return {};
  const out = {};
  const { it, bdc, ind, safety } = data;
  if (it && it.tables) {
    // the IT Checks page's own count: every saved run merged, newest result per table
    const tone = it.passed === it.tables ? 'ok' : it.critical || it.errors ? 'bad' : 'warn';
    out.IT_Checks = { value: it.passed, label: `of ${fmt(it.tables)} tables passed`, tone };
  }
  if (bdc && bdc.avg_pass != null) {
    out.Business_defined_checks = { value: bdc.avg_pass, decimals: 1, suffix: '%', label: `avg pass · ${fmt(bdc.rules)} rules`, tone: verdict(null, bdc.avg_pass) };
  }
  if (ind) {
    out.IND_CTA_DQ = { value: ind.open, label: ind.new_7d ? `open issues · +${fmt(ind.new_7d)} this week` : 'open issues', tone: ind.open ? 'warn' : 'ok' };
  }
  if (safety && safety.avg_pass != null) {
    // the Safety page drops a trailing .0
    out.Safety_DQ = { value: safety.avg_pass, decimals: Number.isInteger(safety.avg_pass) ? 0 : 1, suffix: '%', label: `avg pass · ${fmt(safety.rules)} rules`, tone: verdict(null, safety.avg_pass) };
  }
  return out;
}

/** "12 Dec, 06:00" for the IT run, or null. */
export function latestRunLabel(data) {
  const at = data?.it?.run_at;
  if (!at) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
