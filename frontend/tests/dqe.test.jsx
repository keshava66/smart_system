// @vitest-environment jsdom
// Data Quality Engine: the URL decides which suite is open, and a URL that
// doesn't match what this person can open is corrected, never left dangling.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Breadcrumbs, { BreadcrumbProvider } from '../src/components/Breadcrumbs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let perms = new Set();
let welcome = {};
vi.mock('../src/context/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p) => perms.has(p), loading: false }),
}));
vi.mock('../src/utils/apiClient', () => ({
  apiFetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
  apiJson: (path) => Promise.resolve(path === '/dq/welcome' ? welcome : {}),
}));
// The suites themselves are tested elsewhere; here only what the engine hands them matters.
const stub = (name) => ({ default: ({ onBack }) => <div data-suite={name} data-back={onBack ? 'yes' : 'no'} onClick={onBack} /> });
vi.mock('../src/pages/BusinessDefinedChecks', () => stub('bdc'));
vi.mock('../src/pages/SafetyDQ', () => stub('safety'));
vi.mock('../src/pages/DataValidation', () => stub('dv'));
vi.mock('../src/pages/IndCtaDataQuality', () => stub('ind'));
vi.mock('../src/pages/ITChecksView', () => ({ default: ({ canSwitch }) => <div data-suite="it" data-back={canSwitch ? 'yes' : 'no'} /> }));

const { default: DQEngine } = await import('../src/pages/DQEngine');

let search = '';
const Probe = () => { search = useLocation().search; return null; };

let host;
let root;
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
async function open(url) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <MemoryRouter initialEntries={[url]}>
      {/* the portal's breadcrumb owns the browser tab title */}
      <BreadcrumbProvider>
        <Breadcrumbs />
        <Routes><Route path="/dqe" element={<><DQEngine /><Probe /></>} /></Routes>
      </BreadcrumbProvider>
    </MemoryRouter>,
  ));
  // lazy suite files resolve on a later tick
  await flush();
  await flush();
}
const suite = () => host.querySelector('[data-suite]');

beforeEach(() => {
  welcome = {};
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  perms = new Set(['viewBusinessChecks', 'viewSafetyDQ', 'viewDataValidation']);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('DQ Engine routing', () => {
  it('opens the suite named in the URL, with a way back to the picker', async () => {
    await open('/dqe?check=Business_defined_checks&tab=trends');
    expect(suite()?.dataset.suite).toBe('bdc');
    expect(suite().dataset.back).toBe('yes');
    expect(search).toBe('?check=Business_defined_checks&tab=trends');
    act(() => suite().click());
    expect(search).toBe('');
    expect(host.textContent).toContain('Choose your check type');
  });

  it('drops an unknown suite from the URL and shows the picker', async () => {
    await open('/dqe?check=Nope');
    expect(search).toBe('');
    expect(suite()).toBeNull();
    expect(host.textContent).toContain('Choose your check type');
  });

  it('sends a suite this role cannot open back to the picker', async () => {
    await open('/dqe?check=IT_Checks');
    expect(search).toBe('');
    expect(host.textContent).toContain('Choose your check type');
  });

  it('drops IT Checks run selections outside IT Checks', async () => {
    await open('/dqe?check=Safety_DQ&run=2026-01-01');
    expect(search).toBe('?check=Safety_DQ');
    expect(suite()?.dataset.suite).toBe('safety');
  });

  it('gives Safety no way back to the picker', async () => {
    await open('/dqe?check=Safety_DQ');
    expect(suite()?.dataset.suite).toBe('safety');
    expect(suite().dataset.back).toBe('no');
  });

  it('skips the picker with one suite and offers no back button', async () => {
    perms = new Set(['viewBusinessChecks']);
    await open('/dqe');
    expect(search).toBe('?check=Business_defined_checks');
    expect(suite()?.dataset.suite).toBe('bdc');
    expect(suite().dataset.back).toBe('no');
  });

  it('explains an engine with no suites instead of an empty picker', async () => {
    perms = new Set();
    await open('/dqe');
    expect(host.textContent).toContain('No check suites available');
  });

  it('titles the browser tab after the open suite', async () => {
    await open('/dqe?check=Safety_DQ');
    expect(document.title).toBe('Safety · Data Quality Engine · SmartHub');
  });
});

describe('DQ Engine welcome screen', () => {
  const cards = () => [...host.querySelectorAll('.dqw-suite')];
  const key = (k) => act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
  const wait = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));

  it('lists only the suites this role can open, numbered in order', async () => {
    await open('/dqe');
    expect(cards().map((b) => b.textContent)).toEqual([
      expect.stringContaining('Data Validation'),
      expect.stringContaining('Business Defined Checks'),
      expect.stringContaining('Safety'),
    ]);
    expect(host.querySelectorAll('.dqw-num')[2].textContent).toBe('03');
    expect(host.querySelector('.dqw-keys').textContent).toMatch(/1\s*to\s*3/);
  });

  it('names each card by its suite, with the description read after it', async () => {
    await open('/dqe');
    const dv = cards()[0];
    const name = dv.getAttribute('aria-labelledby').split(' ').map((id) => host.querySelector(`#${id}`).textContent).join(' ');
    expect(name).toBe('Data Validation Beta');
    expect(host.querySelector(`#${dv.getAttribute('aria-describedby')}`).textContent).toMatch(/source to target/);
  });

  it('opens a suite from a click', async () => {
    await open('/dqe');
    act(() => cards()[1].click());
    await wait(700);
    expect(search).toBe('?check=Business_defined_checks');
    expect(suite()?.dataset.suite).toBe('bdc');
  });

  it('opens a suite from its number key, but not while typing', async () => {
    await open('/dqe');
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    key('3');
    await wait(700);
    expect(search).toBe('');
    input.remove();
    key('9');
    await wait(700);
    expect(search).toBe('');
    key('3');
    await wait(700);
    expect(search).toBe('?check=Safety_DQ');
  });

  it('backs out of a launch with Escape', async () => {
    await open('/dqe');
    act(() => cards()[0].click());
    key('Escape');
    await wait(700);
    expect(search).toBe('');
    expect(host.textContent).toContain('Choose your check type');
  });

  it('opens at once, with no curtain, when motion is reduced', async () => {
    const motion = await import('../src/utils/motion');
    motion.setReducedMotion(true);
    try {
      await open('/dqe');
      act(() => cards()[2].click());
      await flush();
      expect(search).toBe('?check=Safety_DQ');
      expect(document.querySelector('.dqw-launch')).toBeNull();
    } finally {
      motion.setReducedMotion(false);
    }
  });

  it('shows each suite\'s real figure and says how recent it is', async () => {
    perms = new Set(['viewITChecks', 'viewBusinessChecks', 'viewSafetyDQ']);
    welcome = {
      it: { run_at: '2026-12-12T06:00:00', tables: 1284, passed: 1271, critical: 9, sample: [] },
      bdc: { tables: 86, rules: 214, avg_pass: 97.4, sample: [] },
      safety: null,   // couldn't be read: that card simply goes without
    };
    await open('/dqe');
    await wait(1300);  // the figures count up
    const text = cards().map((b) => b.textContent);
    expect(text[0]).toContain('1,271');
    expect(text[0]).toContain('of 1,284 tables passed');
    expect(text[1]).toContain('97.4%');
    expect(text[1]).toContain('avg pass · 214 rules');
    expect(host.querySelectorAll('.dqw-stat')).toHaveLength(2);
    expect(host.querySelector('.dqw-asof').textContent).toMatch(/Latest results · IT Checks updated 12 Dec/);
  });
});

describe('welcome figures', async () => {
  const { toRecords, suiteStats, loadingSuites, verdict } = await import('../src/pages/dqe/welcomeData');

  it('reads every status word the suites use', () => {
    expect(['PASSED', 'PASS', 'WARNING', 'CRITICAL', 'FAIL', 'ERROR'].map((s) => verdict(s))).toEqual(['ok', 'ok', 'warn', 'bad', 'bad', 'bad']);
    expect([verdict(null, 99), verdict(null, 90), verdict(null, 50)]).toEqual(['ok', 'warn', 'bad']);
  });

  it('turns real tables and rules into gate records', () => {
    const [miss, ok, rule] = toRecords({
      it: { sample: [{ name: 'SUBMISSIONS', source: 8430, target: 8417, status: 'CRITICAL' }, { name: 'APPS', source: 5, target: 5, status: 'PASSED' }] },
      bdc: { sample: [{ name: 'BDC_1', dataset: 'Labels', pass: 91.25, status: 'WARNING' }] },
    });
    expect(miss).toMatchObject({ id: 'SUBMISSIONS', suite: 'IT_Checks', verdict: 'bad', c1: ['8,430', '8,417'], c2: ['rows', '−13'] });
    expect(ok.c2[1]).toBe('match');
    expect(rule).toMatchObject({ verdict: 'warn', c1: ['···', '91.3%'], c2: ['Labels', 'Labels'] });
  });

  it('keeps big counts short enough for a card cell', () => {
    const [big, ind] = toRecords({
      it: { sample: [{ name: 'EVENTS', source: 12_345_678, target: 12_200_000, status: 'CRITICAL' }] },
      ind: { sample: [{ name: 'IND_DUP_NAME', open: 3088 }] },
    });
    expect(big.c1).toEqual(['12.3M', '12.2M']);
    expect(big.c2[1]).toBe('−145.7K');
    expect(ind).toMatchObject({ suite: 'IND_CTA_DQ', verdict: 'warn', c1: ['···', '3,088'], c2: ['open', 'open'] });
  });

  it('counts IT tables the way the IT Checks page does', () => {
    const tone = (it) => suiteStats({ it }).IT_Checks.tone;
    expect(tone({ tables: 5, passed: 5, critical: 0, errors: 0 })).toBe('ok');
    expect(tone({ tables: 5, passed: 4, critical: 0, errors: 0 })).toBe('warn');
    expect(tone({ tables: 5, passed: 3, critical: 1, errors: 0 })).toBe('bad');
    expect(suiteStats({ it: { tables: 1284, passed: 1271 } }).IT_Checks).toMatchObject({ value: 1271, label: 'of 1,284 tables passed' });
  });

  it('shows a placeholder only for figures still on their way', () => {
    expect(loadingSuites(undefined).size).toBe(4);
    expect([...loadingSuites({ it: null, pending: ['it'] })]).toEqual(['IT_Checks']);
    expect(loadingSuites(null).size).toBe(0);
    expect(loadingSuites({ it: null }).size).toBe(0);
  });

  it('leaves out suites with nothing to show', () => {
    expect(suiteStats(undefined)).toEqual({});
    expect(Object.keys(suiteStats({ it: null, ind: { open: 0, new_7d: 0 } }))).toEqual(['IND_CTA_DQ']);
  });
});

describe('gate frame pacing', async () => {
  const { createPacer } = await import('../src/pages/dqe/gateMath');
  // feeds the pacer display frames; costMs is how long each drawn frame keeps the next one waiting
  const run = (pacer, ms, costMs, start = 0) => {
    let t = start, drawn = 0, frames = 0;
    while (t < start + ms) {
      frames++;
      if (pacer.tick(t)) { drawn++; t += costMs; } else t += 1000 / 60;
    }
    return { t, drawn, frames };
  };

  it('draws every frame on a machine that keeps up', () => {
    const p = createPacer();
    const { drawn, frames } = run(p, 5000, 1000 / 60);
    expect(drawn).toBe(frames);
  });

  it('settles a machine that can\'t keep up into an even every-other-frame rhythm, and recovers', () => {
    const p = createPacer();
    // 40 fps worth of work on a 60 Hz screen: draws land 25 ms apart
    let r = run(p, 3000, 25);
    r = run(p, 2000, 1000 / 60, r.t);
    expect(r.drawn / r.frames).toBeCloseTo(0.5, 1);   // half rate, every other frame
    // the machine frees up: the next probe finds full speed holds
    r = run(p, 15000, 1000 / 60, r.t);
    const tail = run(p, 2000, 1000 / 60, r.t);
    expect(tail.drawn).toBe(tail.frames);
  });
});
