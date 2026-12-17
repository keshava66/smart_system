import { apiFetch } from './apiClient';
import { breadcrumbFor } from '../config/tools';

// Sends this browser's errors to System Logs (Audit Log > System Logs).
// Reports are batched, sent a moment later, and kept in memory until the
// server has them (signed out, offline or a failed send: they wait). Each
// carries the last few things that happened in the tab (breadcrumbs), which is
// what makes an error explainable. Never throws, and never reports itself.
const ENDPOINT = '/api/system-logs/client';
const FLUSH_MS = 2000;
const RETRY_MAX_MS = 60_000;
const MAX_QUEUE = 50;
const MAX_CRUMBS = 20;
const REPEAT_MS = 2000;                    // the same error from a render loop counts once per 2s
const BATCH_BYTES = 200_000;               // the server takes up to 1 MB a request
const KEEPALIVE_BYTES = 60_000;            // browsers cap a request that outlives the page at 64 KB

// Survive a hot reload in development; import.meta.hot is undefined in a build.
const queue = import.meta.hot?.data.queue ?? [];
const crumbs = import.meta.hot?.data.crumbs ?? [];
if (import.meta.hot) Object.assign(import.meta.hot.data, { queue, crumbs });
const lastSeen = new Map();
let timer = null;
let sending = false;
let retryMs = 0;

const clip = (v, n) => String(v ?? '').slice(0, n);
const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text).length;
const now = () => new Date().toISOString();

const newId = () => {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(16).padStart(12, '0')}-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;
};

// The deploy this tab is running: the hash in the main bundle's name.
const BUILD = (() => {
  try { return (import.meta.url.match(/-([\w-]{8,})\.js/) || [])[1] || 'dev'; } catch { return ''; }
})();

// The page this tab is on, by the same name its breadcrumb shows
// ("Data Quality Engine › IT Checks"), and its address. Read from the URL at
// the moment of asking, so a call made while a new page mounts names that page.
let pageCache = { href: '', name: '', path: '' };
export function currentPage() {
  if (typeof window === 'undefined') return { name: '', path: '' };
  const { href, pathname, search } = window.location;
  if (pageCache.href !== href) {
    let name = '';
    try {
      const trail = breadcrumbFor(pathname, search).map((s) => s.label);
      name = (trail.length > 1 ? trail.slice(1) : trail).join(' › ');
    } catch { /* keep it unnamed */ }
    pageCache = { href, name: clip(name, 200), path: clip(pathname + search, 500) };
  }
  return { name: pageCache.name, path: pageCache.path };
}

export function addBreadcrumb(type, text) {
  crumbs.push({ at: now(), type: clip(type, 20), text: clip(text, 300) });
  if (crumbs.length > MAX_CRUMBS) crumbs.shift();
}

function schedule(ms = FLUSH_MS) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; flushErrors(); }, ms);
}

function push(report) {
  const key = `${report.kind}|${report.name}|${report.message}|${(report.stack || '').split('\n')[1] || ''}|${report.api || ''}`;
  const t = Date.now();
  if (t - (lastSeen.get(key) || 0) < REPEAT_MS) return;
  lastSeen.set(key, t);
  if (lastSeen.size > 200) lastSeen.delete(lastSeen.keys().next().value);
  const here = currentPage();
  queue.push({
    id: newId(),
    at: t,
    page: here.path,
    page_name: here.name,
    ua: clip(navigator.userAgent, 400),
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    build: BUILD,
    breadcrumbs: crumbs.slice(),
    ...report,
  });
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  schedule();
}

const describe = (error) => {
  if (error instanceof Error) return { name: clip(error.name || 'Error', 120), message: clip(error.message, 4000), stack: clip(error.stack, 20000) };
  if (error && typeof error === 'object') {
    let message;
    try { message = JSON.stringify(error); } catch { message = String(error); }
    return { name: clip(error.name || 'Error', 120), message: clip(error.message || message, 4000), stack: clip(error.stack, 20000) };
  }
  return { name: 'Error', message: clip(error, 4000), stack: '' };
};

/** A caught error worth reporting. kind: 'error' | 'rejection' | 'react'. */
export function reportError(error, { kind = 'error', componentStack = '' } = {}) {
  try {
    push({ kind, ...describe(error), component_stack: clip(componentStack, 6000) });
  } catch { /* never let reporting break the page */ }
}

/** A call the backend never answered properly: the gateway (502-504) or the network. */
export function reportApiFailure(method, path, status) {
  try {
    const api = clip(String(path).replace(/^https?:\/\/[^/]+/i, '').split('?')[0], 300);
    if (!api.startsWith('/') || api.endsWith(ENDPOINT)) return;
    if (!status && typeof navigator !== 'undefined' && navigator.onLine === false) return;   // the person is offline, not us
    push({ kind: 'network', method: clip(method || 'GET', 10).toUpperCase(), api, status: status || 0, message: '' });
  } catch { /* never let reporting break the page */ }
}

/** Send what's queued. Safe to call any time; calls share one run. */
export async function flushErrors() {
  if (sending || !queue.length) return;
  sending = true;
  // As many as fit in one request; a page that is closing gets the small kind
  // that survives it.
  const closing = document.visibilityState === 'hidden';
  const limit = closing ? KEEPALIVE_BYTES : BATCH_BYTES;
  const events = [];
  let size = 12;
  for (const { at, ...e } of queue) {
    const one = JSON.stringify({ ...e, age_ms: Date.now() - at });
    const n = bytes(one) + 1;
    if (events.length && size + n > limit) break;
    events.push(one);
    size += n;
  }
  const batch = new Set(queue.slice(0, events.length));
  try {
    const body = `{"events":[${events.join(',')}]}`;
    const res = await apiFetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: closing && size <= KEEPALIVE_BYTES,
      interactive: false,
    });
    // 4xx other than a missing sign-in will never succeed: let them go
    if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429)) {
      const rest = queue.filter((e) => !batch.has(e));       // the queue may have moved on while this was out
      queue.splice(0, queue.length, ...rest);
      retryMs = 0;
    } else {
      throw new Error(String(res.status));
    }
  } catch {
    retryMs = Math.min(Math.max(FLUSH_MS * 2, retryMs * 2), RETRY_MAX_MS);
    sending = false;
    schedule(retryMs);
    return;
  }
  sending = false;
  if (queue.length) schedule(200);
}

const isNoise = (reason) =>
  !reason || reason.name === 'AbortError' || reason.name === 'ApiError' || reason.redirecting;

const onError = (event) => {
  const el = event.target;
  // A script or stylesheet that didn't load (a stale chunk after a deploy, a CDN blip)
  if (el && el !== window && (el.tagName === 'SCRIPT' || (el.tagName === 'LINK' && el.rel === 'stylesheet'))) {
    reportError(new Error(`Failed to load ${el.src || el.href}`), { kind: 'error' });
    return;
  }
  if (!(event instanceof ErrorEvent)) return;
  reportError(event.error || new Error(event.message || 'Script error.'), { kind: 'error' });
};

const onRejection = (event) => {
  if (isNoise(event.reason)) return;
  reportError(event.reason, { kind: 'rejection' });
};

const describeArg = (a) => {
  if (a instanceof Error) return `${a.name}: ${a.message}`;
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch { return String(a); }
};

// The listeners go on once per page and call whichever copy of this module is
// current, so a hot reload in development swaps the code behind them instead
// of leaving the first copy's listeners running.
if (typeof window !== 'undefined') {
  window.__smarthubErrorReporter = {
    onError,
    onRejection,
    crumb: (level, args) => addBreadcrumb(`console.${level}`, args.map(describeArg).join(' ')),
    flush: flushErrors,
    wake: () => schedule(200),
  };
  if (!window.__smarthubErrorReporterOn) {
    window.__smarthubErrorReporterOn = true;
    const current = () => window.__smarthubErrorReporter;
    window.addEventListener('error', (event) => current().onError(event), true);
    window.addEventListener('unhandledrejection', (event) => current().onRejection(event));
    // console output becomes context for the next error, not a report of its own
    ['error', 'warn'].forEach((level) => {
      const original = console[level];
      console[level] = (...args) => {
        try { current().crumb(level, args); } catch { /* keep logging */ }
        original.apply(console, args);
      };
    });
    window.addEventListener('online', () => current().wake());
    window.addEventListener('pagehide', () => { current().flush(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') current().flush(); });
  }
}
