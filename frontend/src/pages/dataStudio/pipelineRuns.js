// Pipeline Studio validation runs as the page sees them, built from the server's run events
// (backend/pipeline_validation.py + pipeline_runs.py). A run belongs to the server: the page only watches it,
// so the same events rebuild it after a reload, an expired session or on someone else's screen.

export const MAX_LOG = 3000;
const STEP_KEYS = ['extract', 'review', 'validate', 'write'];

// steps still going when a run ends didn't finish
export const failRunning = (r) => Object.fromEntries(STEP_KEYS.map((k) => [k, r[k] === 'running' || r[k] === 'pending' ? 'failed' : r[k]]));

const BLANK = {
  id: null, pipelineId: null, pipelineName: '', db: null, phase: null, mine: true, startedBy: '', status: 'running',
  extract: 'pending', review: 'pending', validate: null, write: null, writeTarget: null,
  logs: {}, report: null, plan: null, token: null, expiresAt: null, key: null, confirmed: false, auto: false,
  result: null, writeInfo: null, errors: [], done: false, seconds: null, startedAt: null,
  stopping: false, reconnecting: false, detached: false,
};

// A run this page is starting, before the server has answered.
export function newRun(fields) {
  return { ...BLANK, startedAt: Date.now(), ...fields };
}

// A run picked up from the server (someone else's, or ours after a reload).
export function runFromMeta(m) {
  return mergeMeta({
    ...BLANK,
    validate: m.phase === 'run' ? 'pending' : null,
    write: m.write ? 'pending' : null,
    confirmed: m.phase === 'run',
  }, m);
}

export function mergeMeta(r, m) {
  return {
    ...r, id: m.id, pipelineId: m.pipeline_id, pipelineName: m.pipeline_name || r.pipelineName, db: m.db, phase: m.phase,
    auto: !!m.auto, mine: !!m.mine, startedBy: m.started_by || '', startedAt: Date.parse(m.started_at) || r.startedAt || Date.now(),
    status: r.done ? r.status : m.status || 'running', reconnecting: false, detached: false,
  };
}

const when = (ts) => {
  const d = ts ? new Date(ts) : new Date();
  return (Number.isNaN(d.getTime()) ? new Date() : d).toLocaleTimeString([], { hour12: false });
};

export const logLine = (ev) => `${when(ev.ts)}\t${ev.message}`;

// Everything but log lines (the page batches those): one event -> the next run state.
export function applyEvent(r, ev) {
  switch (ev.type) {
    case 'run': return mergeMeta(r, ev.run);
    case 'step': return { ...r, [ev.step]: ev.state, ...(ev.step === 'validate' && ev.state === 'running' ? { confirmed: true } : {}) };
    case 'extract': return { ...r, report: ev.report };
    case 'plan': return { ...r, plan: ev.plan, token: ev.token || null,
      expiresAt: ev.token && ev.expires_in ? (Date.parse(ev.ts) || Date.now()) + ev.expires_in * 1000 : null };
    case 'result': return { ...r, result: ev.result };
    case 'write': return { ...r, writeInfo: ev };
    case 'error': return { ...r, errors: [...r.errors, ev.message] };
    case 'done': return { ...r, ...failRunning(r), done: true, seconds: ev.seconds ?? r.seconds,
      status: ev.status || (ev.ok ? 'success' : 'failed'), stopping: false, reconnecting: false };
    default: return r;
  }
}

export const addLogs = (r, batch) => {
  const add = Object.entries(batch).filter(([, v]) => v.length);
  if (!add.length) return r;
  return { ...r, logs: { ...r.logs, ...Object.fromEntries(add.map(([k, v]) => [k, [...(r.logs[k] || []), ...v].slice(-MAX_LOG)])) } };
};

// Reconnect backoff: 1s, 2s, 4s ... 30s
export const retryDelay = (n) => Math.min(30_000, 1000 * 2 ** Math.min(n, 5));
export const MAX_RETRIES = 40;

// The last run you started per pipeline, so coming back (new tab, reload, expired session) shows it again.
// Only ids: the server decides what each viewer sees.
const STORE = 'pv:lastRuns';
const read = () => {
  try { return JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch { return {}; }
};
export function rememberRun(pipelineId, runId) {
  try {
    const all = read();
    delete all[pipelineId];   // re-added last, so the oldest entries go first
    all[pipelineId] = runId;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete all[k];   // oldest first
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch { /* storage unavailable: the page still works, it just won't reopen the run */ }
}
export const rememberedRun = (pipelineId) => read()[pipelineId] || null;
export function forgetRun(pipelineId) {
  try {
    const all = read();
    delete all[pipelineId];
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch { /* storage unavailable */ }
}
