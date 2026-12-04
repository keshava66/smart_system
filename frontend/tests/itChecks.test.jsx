// @vitest-environment jsdom
// IT Checks: what the page shows while results load, when they can't, and how
// a link that names runs, sources, tables or pages that aren't there is handled.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Breadcrumbs, { BreadcrumbProvider } from '../src/components/Breadcrumbs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
HTMLCanvasElement.prototype.getContext = () => null; // jsdom has no canvas: the page must cope
Element.prototype.scrollIntoView ??= () => {};

let perms;
vi.mock('../src/context/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p) => perms.has(p), loading: false }),
}));

// One fake backend. Each test sets what the endpoints answer.
class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; this.detail = message; }
}
let routes;
const calls = [];
const answer = (path) => {
  calls.push(path);
  const key = Object.keys(routes).filter((k) => path.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  const r = key ? routes[key] : { status: 404, detail: 'Not Found' };
  const v = typeof r === 'function' ? r(path) : r;
  if (v instanceof Error) return Promise.reject(v);
  if (v?.status) return Promise.reject(new ApiError(v.detail, v.status));
  return Promise.resolve(v);
};
vi.mock('../src/utils/apiClient', () => ({
  ApiError: class extends Error {},
  apiJson: (path) => answer(path),
  apiFetch: (path) => answer(path).then((d) => ({ ok: true, status: 200, json: () => Promise.resolve(d) })),
  apiEventSource: () => ({ close() {} }),
  downloadFile: () => Promise.resolve(),
}));

const { default: DQEngine } = await import('../src/pages/DQEngine');
await import('../src/pages/ITChecksView'); // the engine lazy-loads it; have it ready

const table = (db, name, status = 'PASSED') => ({
  _source_db: db, table_name: name, snowflake_table: name, status,
  row_counts: { source: 10, snowflake: status === 'PASSED' ? 10 : 7, match: status === 'PASSED' },
});
const report = (tables) => ({
  report_data: { pipeline_results: [{ pipeline_name: 'p', source_schema: 'S', snowflake_database: 'SF', snowflake_schema: 'SC', validation_results: { table_validations: tables } }] },
  runs_merged: 1,
});
const RUNS = { runs: [{ load_date: '2026-11-19 10:00:00.000', database: 'Insight7' }, { load_date: '2026-11-18 10:00:00.000', database: 'RIMDocs' }] };

let loc;
let go;
const Probe = () => { loc = useLocation(); go = useNavigate(); return null; };
const params = () => new URLSearchParams(loc.search);

let host;
let root;
const flush = async (n = 4) => { for (let i = 0; i < n; i++) await act(() => new Promise((r) => setTimeout(r, 0))); };
async function open(url) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <MemoryRouter initialEntries={[url]}>
      <BreadcrumbProvider>
        {/* the page's buttons live in the portal's breadcrumb bar */}
        <Breadcrumbs />
        <Routes><Route path="/dqe" element={<><DQEngine /><Probe /></>} /></Routes>
      </BreadcrumbProvider>
    </MemoryRouter>,
  ));
  await flush(8);
}
const text = () => host.textContent;
const button = (label) => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === label);

beforeEach(() => {
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  perms = new Set(['viewITChecks', 'runITChecks']);
  calls.length = 0;
  routes = {
    '/dq/validation_report_dates': RUNS,
    '/dq/validation_report': report([table('INSIGHT7_DB', 'ORDERS'), table('INSIGHT7_DB', 'LINES', 'CRITICAL'), table('HAQ_DB', 'PRODUCTS')]),
    '/dq/oracle_connections': { configured: [], has_default: true },
    '/api/it-validation-status': {},
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.restoreAllMocks();
});

describe('IT Checks loading', () => {
  it('shows the results once they load', async () => {
    await open('/dqe?check=IT_Checks');
    expect(text()).toContain('tables watched');
    expect(text()).toContain('1 table needs attention');
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(3);
  });

  it('treats "no runs saved yet" as an empty page, not an error', async () => {
    routes['/dq/validation_report'] = { status: 404, detail: 'No validation runs have been saved yet.' };
    await open('/dqe?check=IT_Checks');
    expect(text()).toContain('No results yet.');
    expect(text()).not.toContain("Couldn't load");
  });

  it('says what went wrong once, offers one retry, and recovers', async () => {
    routes['/dq/validation_report'] = { status: 503, detail: "Couldn't read IT Checks results from Snowflake. Try again in a moment." };
    await open('/dqe?check=IT_Checks');
    expect(text()).toContain("Couldn't read IT Checks results from Snowflake");
    expect(host.querySelectorAll('.toast')).toHaveLength(0); // the page says it; no toast as well
    expect([...host.querySelectorAll('button')].filter((b) => b.textContent.includes('Try again'))).toHaveLength(1);

    routes['/dq/validation_report'] = report([table('INSIGHT7_DB', 'ORDERS')]);
    await act(() => button('Try again').click());
    await flush();
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(1);
    expect(text()).not.toContain("Couldn't read");
  });

  it('explains an unreachable server in plain words', async () => {
    routes['/dq/validation_report'] = new TypeError('Failed to fetch');
    await open('/dqe?check=IT_Checks');
    expect(text()).toContain("Can't reach the server");
  });

  it('keeps results on screen when reloading them fails, and says so', async () => {
    await open('/dqe?check=IT_Checks');
    routes['/dq/validation_report'] = { status: 503, detail: 'Snowflake is down' };
    await act(() => host.querySelector('[aria-label="Reload results"]').click());
    await flush();
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(3);
    expect(host.querySelector('.toast').textContent).toContain('Snowflake is down');
  });

  it('loads picked runs from the URL once, and Back returns to all runs', async () => {
    await open('/dqe?check=IT_Checks');
    const before = calls.filter((c) => c.startsWith('/dq/validation_report?') || c === '/dq/validation_report').length;
    act(() => go('/dqe?check=IT_Checks&run=2026-11-19%2010%3A00%3A00.000'));
    await flush();
    const picked = calls.filter((c) => c.includes('load_date=2026-11-19'));
    expect(picked).toHaveLength(1);
    act(() => go(-1));
    await flush();
    expect(calls.filter((c) => c === '/dq/validation_report')).toHaveLength(before + 1);
  });

  it("drops results for other runs when picked runs can't be loaded, and offers all runs", async () => {
    await open('/dqe?check=IT_Checks');
    routes['/dq/validation_report?load_date'] = { status: 404, detail: 'gone' };
    act(() => go('/dqe?check=IT_Checks&run=2020-01-01%2000%3A00%3A00.000'));
    await flush();
    expect(text()).toContain("The selected runs aren't saved anymore");
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(0); // not the old runs under the new label
    await act(() => button('Show all runs').click());
    await flush();
    expect(params().getAll('run')).toEqual([]);
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(3);
  });
});

describe('IT Checks links', () => {
  it('falls back to defaults for values it does not know', async () => {
    await open('/dqe?check=IT_Checks&status=BOGUS&sort=nope&tab=nope&size=7');
    // every table, not an empty "BOGUS" view
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(3);
    expect(host.querySelector('.tile.active')?.dataset.k).toBe('ALL');
    ['status', 'sort', 'tab', 'size'].forEach((k) => expect(params().get(k)).toBeNull()); // and the link is tidied
  });

  it('shows Lift_DEV and Lift_PROD as one Lift source, and reads old Lift_PROD links', async () => {
    routes['/dq/validation_report'] = report([table('Lift_PROD', 'A'), table('LIFT_DEV', 'B', 'CRITICAL'), table('INSIGHT7_DB', 'C')]);
    await open('/dqe?check=IT_Checks&db=Lift_PROD');
    const cards = [...host.querySelectorAll('.flowzone button.node b')].map((b) => b.textContent);
    expect(cards).toEqual(expect.arrayContaining(['Lift', 'Insight7']));
    expect(cards.filter((c) => /lift/i.test(c))).toEqual(['Lift']);
    expect(params().get('db')).toBe('Lift');
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(2);
  });

  it('removes a source that is not in the results', async () => {
    await open('/dqe?check=IT_Checks&db=Nowhere');
    expect(params().get('db')).toBeNull();
    expect(host.querySelectorAll('tbody tr:not(.skel)')).toHaveLength(3);
  });

  it('removes a table that is not in the results and says so', async () => {
    await open('/dqe?check=IT_Checks&table=X%7CS%7Cp%7CGONE&tab=columns');
    expect(params().get('table')).toBeNull();
    expect(params().get('tab')).toBeNull();
    expect(host.querySelector('.toast').textContent).toContain("GONE isn't in these results");
  });

  it('opens a linked table once the results arrive', async () => {
    await open('/dqe?check=IT_Checks&table=INSIGHT7_DB%7CS%7Cp%7CLINES');
    expect(host.querySelector('.drawer.show')).not.toBeNull();
    expect(params().get('table')).toBe('INSIGHT7_DB|S|p|LINES');
  });

  it('moves a page past the end back to the last page', async () => {
    await open('/dqe?check=IT_Checks&page=9');
    expect(params().get('page')).toBeNull(); // page 1 is the default
  });
});

describe('IT Checks re-validate', () => {
  it('only offers it for Oracle sources, and says why not for the rest', async () => {
    await open('/dqe?check=IT_Checks');
    const rows = [...host.querySelectorAll('tbody tr')];
    const btn = (name) => rows.find((r) => r.textContent.includes(name)).querySelector('[aria-label="Re-validate"]');
    expect(btn('ORDERS').disabled).toBe(false);
    expect(btn('PRODUCTS').disabled).toBe(true); // HAQ is MariaDB
    expect(btn('PRODUCTS').dataset.tip).toContain('Pipeline Studio');
  });

  const cta = () => [...host.querySelectorAll('.cta button')].find((b) => /failing/i.test(b.textContent));

  it('counts only re-validatable tables, and says when some are not', async () => {
    routes['/dq/validation_report'] = report([table('INSIGHT7_DB', 'A', 'CRITICAL'), table('HAQ_DB', 'B', 'CRITICAL'), table('HAQ_DB', 'C')]);
    await open('/dqe?check=IT_Checks');
    expect(cta().textContent).toBe('Re-validate 1 failing');
    expect(cta().disabled).toBe(false);
    expect(cta().dataset.tip).toBe("1 other failing table can't be re-validated here");
  });

  it('never says "Nothing failing" while tables are failing', async () => {
    routes['/dq/validation_report'] = report([table('HAQ_DB', 'B', 'CRITICAL'), table('HAQ_DB', 'C')]);
    await open('/dqe?check=IT_Checks');
    expect(cta().textContent).toBe('Re-validate 1 failing');
    expect(cta().disabled).toBe(true);
    expect(cta().dataset.tip).toContain('Pipeline Studio');
  });

  it('says "Nothing failing" when nothing is', async () => {
    routes['/dq/validation_report'] = report([table('HAQ_DB', 'C'), table('INSIGHT7_DB', 'D')]);
    await open('/dqe?check=IT_Checks');
    expect(cta().textContent).toBe('Nothing failing');
  });

  it('is hidden without permission to run checks', async () => {
    perms = new Set(['viewITChecks']);
    await open('/dqe?check=IT_Checks');
    expect(host.querySelector('[aria-label="Re-validate"]')).toBeNull();
    expect(calls).not.toContain('/dq/oracle_connections');
  });
});
