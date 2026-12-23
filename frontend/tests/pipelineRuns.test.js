// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_LOG, addLogs, applyEvent, forgetRun, newRun, rememberRun, rememberedRun, retryDelay, runFromMeta,
} from '../src/pages/dataStudio/pipelineRuns';

const META = {
  id: 'a'.repeat(32), pipeline_id: 'p1', pipeline_name: 'Pipe One', db: 'lift', phase: 'run', auto: false, write: true,
  started_by: 'Doe, Jane', started_at: '2026-12-17T11:40:00-05:00', status: 'running', mine: false,
};
const replay = (r, events) => events.reduce(applyEvent, r);

describe('a run picked up from the server', () => {
  it('rebuilds from its events, whoever is watching', () => {
    const r = replay(runFromMeta(META), [
      { type: 'start' },
      { type: 'extract', report: [{ pipeline_name: 'Pipe One' }] },
      { type: 'step', step: 'extract', state: 'done' },
      { type: 'plan', plan: [{ ok: true }], token: null },
      { type: 'step', step: 'review', state: 'done' },
      { type: 'step', step: 'validate', state: 'running' },
      { type: 'step', step: 'write', state: 'pending' },
      { type: 'result', result: [{ status: 'SUCCESS' }] },
      { type: 'step', step: 'validate', state: 'done' },
      { type: 'write', written: true, table: 'T' },
      { type: 'step', step: 'write', state: 'done' },
      { type: 'done', ok: true, seconds: 12.5, status: 'success' },
    ]);
    expect(r).toMatchObject({
      id: META.id, mine: false, startedBy: 'Doe, Jane', confirmed: true, extract: 'done', review: 'done', validate: 'done',
      write: 'done', done: true, seconds: 12.5, status: 'success', token: null,
    });
    expect(r.result).toHaveLength(1);
    expect(r.writeInfo.written).toBe(true);
    expect(r.startedAt).toBe(Date.parse(META.started_at));
  });

  it('marks unfinished steps failed when it is stopped', () => {
    const r = replay(runFromMeta(META), [
      { type: 'step', step: 'extract', state: 'running' },
      { type: 'error', message: 'Stopped by Doe, Jane' },
      { type: 'done', ok: false, seconds: 3, status: 'stopped' },
    ]);
    expect(r).toMatchObject({ extract: 'failed', validate: 'failed', write: 'failed', done: true, status: 'stopped' });
    expect(r.errors).toEqual(['Stopped by Doe, Jane']);
  });

  it('counts a review from when the server made it', () => {
    const r = applyEvent(newRun({ pipelineId: 'p1' }), { type: 'plan', plan: [], token: 'tok', expires_in: 1800, ts: '2026-12-17T16:00:00Z' });
    expect(r.token).toBe('tok');
    expect(r.expiresAt).toBe(Date.parse('2026-12-17T16:00:00Z') + 1800 * 1000);
  });

  it('keeps the page state when the run details arrive', () => {
    const r = applyEvent(newRun({ pipelineId: 'p1', key: 'k', auto: true }), { type: 'run', run: { ...META, phase: 'prepare', auto: true, mine: true } });
    expect(r).toMatchObject({ key: 'k', auto: true, mine: true, id: META.id, phase: 'prepare' });
  });
});

describe('log lines', () => {
  it('keeps only the newest lines per step', () => {
    let r = newRun({});
    r = addLogs(r, { validate: Array.from({ length: MAX_LOG }, (_, i) => `a${i}`) });
    r = addLogs(r, { validate: ['last'], extract: [] });
    expect(r.logs.validate).toHaveLength(MAX_LOG);
    expect(r.logs.validate.at(-1)).toBe('last');
    expect(r.logs.extract).toBeUndefined();
  });
});

describe('reconnecting', () => {
  it('backs off up to 30 seconds', () => {
    expect([0, 1, 2, 5, 9].map(retryDelay)).toEqual([1000, 2000, 4000, 30_000, 30_000]);
  });
});

describe('your last run per pipeline', () => {
  beforeEach(() => localStorage.clear());

  it('is remembered across reloads and can be forgotten', () => {
    rememberRun('p1', 'r1');
    rememberRun('p1', 'r2');
    expect(rememberedRun('p1')).toBe('r2');
    forgetRun('p1');
    expect(rememberedRun('p1')).toBeNull();
  });

  it('drops the oldest beyond 50 pipelines', () => {
    for (let i = 0; i < 55; i += 1) rememberRun(`p${i}`, `r${i}`);
    rememberRun('p0', 'again');   // used again: now the newest
    expect(rememberedRun('p1')).toBeNull();
    expect(rememberedRun('p0')).toBe('again');
    expect(rememberedRun('p54')).toBe('r54');
  });
});
