// @vitest-environment jsdom
// Pipeline Studio watches runs the server owns: it picks a running one up when you open its pipeline, follows your
// last one after a reload or an expired session, resumes after a dropped connection, and stops runs on the server.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const streams = [];
const calls = [];
let answers = {};

vi.mock('../src/utils/apiClient', () => ({
  apiJson: vi.fn((path, opts = {}) => {
    calls.push({ path, opts });
    const hit = Object.keys(answers).find((k) => path.startsWith(k));
    if (!hit) return Promise.reject(new Error(`unexpected ${path}`));
    const a = answers[hit];
    return typeof a === 'function' ? a(path, opts) : Promise.resolve(a);
  }),
  apiEventSource: vi.fn((path, opts = {}) => {
    const s = { path, opts, closed: false, onmessage: null, onerror: null, onend: null, close() { s.closed = true; } };
    streams.push(s);
    return s;
  }),
}));

const { useValidation } = await import('../src/pages/dataStudio/useValidation');
const { rememberRun, rememberedRun } = await import('../src/pages/dataStudio/pipelineRuns');

const RID = 'a'.repeat(32);
const meta = (over = {}) => ({ id: RID, pipeline_id: 'p1', pipeline_name: 'Pipe One', db: 'lift', phase: 'run', auto: false, write: false,
  started_by: 'Doe, Jane', started_at: '2026-12-17T11:40:00-05:00', status: 'running', mine: false, ...over });
const send = async (s, ev) => { await act(async () => { s.onmessage({ data: JSON.stringify(ev) }); }); };
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

let v;
let root;
let host;
function Harness() {
  v = useValidation({ canValidate: true, canHistory: true });
  return null;
}

beforeEach(async () => {
  streams.length = 0;
  calls.length = 0;
  localStorage.clear();
  answers = {
    '/api/pipeline-validation/setup': { extractor: { ready: true }, databases: [{ id: 'lift', label: 'LIFT', ready: true, can_write: false }], can_capture: false },
    '/api/pipeline-validation/support': {},
    '/api/pipeline-validation/latest': { pipelines: {} },
    '/api/pipeline-validation/runs?active=true': { runs: [] },
    '/api/pipeline-validation/runs?pipeline_id=': { runs: [] },
  };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => { root.render(<Harness />); });
  await flush();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('opening a pipeline', () => {
  it("picks up a validation someone else is running, read-only", async () => {
    answers['/api/pipeline-validation/runs?pipeline_id='] = { runs: [meta()] };
    await act(async () => { v.pick({ id: 'p1', name: 'Pipe One' }); });
    await flush();
    const s = streams.at(-1);
    expect(s.path).toBe(`/api/pipeline-validation/runs/${RID}/stream`);
    await send(s, { type: 'run', run: meta() });
    await send(s, { type: 'log', step: 'validate', message: 'hello', seq: 3, ts: '2026-12-17T16:41:00Z' });
    expect(v.running).toBe(true);
    expect(v.run).toMatchObject({ mine: false, startedBy: 'Doe, Jane', confirmed: true });
    await send(s, { type: 'done', ok: true, seconds: 5, status: 'success', seq: 4 });
    expect(v.run.done).toBe(true);
    expect(v.run.logs.validate.at(-1)).toMatch(/\thello$/);
    expect(rememberedRun('p1')).toBeNull();   // not mine: nothing to come back to
  });

  it('shows your last run again after a reload, but not an old one of someone else', async () => {
    rememberRun('p1', RID);
    answers['/api/pipeline-validation/runs?pipeline_id='] = { runs: [meta({ status: 'success', mine: true })] };
    await act(async () => { v.pick({ id: 'p1', name: 'Pipe One' }); });
    await flush();
    expect(streams.at(-1).path).toBe(`/api/pipeline-validation/runs/${RID}/stream`);

    const before = streams.length;
    answers['/api/pipeline-validation/runs?pipeline_id='] = { runs: [meta({ id: 'b'.repeat(32), pipeline_id: 'p2', status: 'success', mine: false })] };
    await act(async () => { v.pick({ id: 'p2', name: 'Pipe Two' }); });
    await flush();
    expect(streams.length).toBe(before);
    expect(v.run).toBeNull();
  });
});

describe('a run this page starts', () => {
  const pickAndStart = async (mode) => {
    await act(async () => { v.pick({ id: 'p1', name: 'Pipe One' }); });
    await flush();
    await act(async () => { v.setDb('lift'); if (mode) v.setRunMode(mode); });
    await act(async () => { v.start(); });
    return streams.at(-1);
  };

  it('goes straight through on the server, and is remembered as yours', async () => {
    const s = await pickAndStart('auto');
    expect(s.path).toBe('/api/pipeline-validation/prepare');
    expect(s.opts.body).toMatchObject({ pipeline_id: 'p1', db: 'lift', auto: true, write: false });
    await send(s, { type: 'run', run: meta({ phase: 'prepare', auto: true, mine: true }) });
    expect(rememberedRun('p1')).toBe(RID);
    expect(v.run.mine).toBe(true);
  });

  it('carries on after the connection drops, from the last event seen', async () => {
    const s = await pickAndStart();
    await send(s, { type: 'run', run: meta({ phase: 'prepare', mine: true }) });
    await send(s, { type: 'step', step: 'extract', state: 'running', seq: 7 });
    vi.useFakeTimers();
    await act(async () => { s.onend(); });
    expect(v.run).toMatchObject({ reconnecting: true, done: false });
    await act(async () => { vi.advanceTimersByTime(1000); });
    const again = streams.at(-1);
    expect(again.path).toBe(`/api/pipeline-validation/runs/${RID}/stream?after=7`);
    await send(again, { type: 'run', run: meta({ phase: 'prepare', mine: true }) });
    expect(v.run.reconnecting).toBe(false);
    await send(again, { type: 'done', ok: true, status: 'success', seq: 9 });
    expect(v.run).toMatchObject({ done: true, status: 'success' });
    vi.useRealTimers();
  });

  it('gives up following a run that is gone, and says it is still running', async () => {
    const s = await pickAndStart();
    await send(s, { type: 'run', run: meta({ phase: 'prepare', mine: true }) });
    await act(async () => { s.onerror({ status: 404, message: 'Not found' }); });
    expect(v.run).toMatchObject({ detached: true, done: false });
  });

  it('a refusal before the run exists ends it with the reason', async () => {
    const s = await pickAndStart();
    await send(s, { type: 'error', message: 'Two validations are already running on this server', status: 429 });
    await send(s, { type: 'done', ok: false });
    expect(v.run).toMatchObject({ done: true, status: 'failed', errors: ['Two validations are already running on this server'] });
  });

  it("shows the run already going when the pipeline is busy", async () => {
    const s = await pickAndStart();
    await send(s, { type: 'busy', run: meta(), message: 'This pipeline is already being validated by Doe, Jane' });
    const theirs = streams.at(-1);
    expect(s.closed).toBe(true);
    expect(theirs.path).toBe(`/api/pipeline-validation/runs/${RID}/stream`);
    expect(v.run).toMatchObject({ id: RID, mine: false, notice: 'This pipeline is already being validated by Doe, Jane' });
  });

  it('stop asks the server and waits for the run to end', async () => {
    answers[`/api/pipeline-validation/runs/${RID}/stop`] = { stopping: true, run_id: RID };
    const s = await pickAndStart();
    await send(s, { type: 'run', run: meta({ phase: 'prepare', mine: true }) });
    await act(async () => { await v.stop(); });
    expect(calls.some((c) => c.path === `/api/pipeline-validation/runs/${RID}/stop` && c.opts.method === 'POST')).toBe(true);
    expect(s.closed).toBe(false);
    expect(v.run.stopping).toBe(true);
    await send(s, { type: 'error', message: 'Stopped by Me', seq: 5 });
    await send(s, { type: 'done', ok: false, status: 'stopped', seq: 6 });
    expect(v.run).toMatchObject({ done: true, status: 'stopped', stopping: false });
  });

  it('closing the page only closes the watching', async () => {
    const s = await pickAndStart();
    await act(async () => { root.unmount(); });
    expect(s.closed).toBe(true);
    expect(calls.some((c) => c.path.includes('/stop'))).toBe(false);
    root = createRoot(host);   // afterEach unmounts again
  });
});

describe('what Config signs in with', () => {
  it('reads it once per validation config, keeps the error, and reads again on request', async () => {
    const cfg = { db: 'lift', file: 'lift_config.json', source: {}, target: null };
    let fail = true;
    answers['/api/pipeline-validation/config-logins'] = () => (fail ? Promise.reject(Object.assign(new Error('x'), { detail: "can't be read" })) : Promise.resolve(cfg));
    expect(v.cfgLogin).toBe(null);   // insight7 isn't set up here: nothing to read
    await act(async () => { v.setDb('lift'); });
    await flush();
    expect(v.cfgLogin).toEqual({ status: 'error', error: "can't be read" });
    fail = false;
    await act(async () => { v.reloadCfgLogins(); });
    await flush();
    expect(v.cfgLogin).toEqual({ status: 'ok', data: cfg });
    await act(async () => { v.setSrcMode('custom'); v.setSrcMode('config'); });
    await flush();
    expect(calls.filter((c) => c.path.startsWith('/api/pipeline-validation/config-logins?db=lift'))).toHaveLength(2);
  });

  it("isn't read while both sides use other logins", async () => {
    await act(async () => { v.setSrcMode('custom'); v.setTgtMode('custom'); v.setDb('lift'); });
    await flush();
    expect(calls.some((c) => c.path.includes('config-logins'))).toBe(false);
  });
});
