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
const bodies = {}; // path -> the last body posted to it
const streams = {}; // path -> the latest stream opened for it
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
  apiJson: (path, opts) => { if (opts?.body) bodies[path] = opts.body; return answer(path); },
  apiFetch: (path) => answer(path).then((d) => ({ ok: true, status: 200, json: () => Promise.resolve(d) })),
  // Streams: a review answers with routes['plan:<db>'] (a plan, or { type: 'error', message }); runs stay open.
  apiEventSource: (path, opts) => {
    calls.push(path + (opts?.body?.db ? `#${opts.body.db}` : ''));
    const es = { close() { es.closed = true; } };
    streams[path] = es;
    if (path === '/api/it-validation-plan') {
      setTimeout(() => {
        const v = routes[`plan:${opts.body.db}`];
        if (!es.closed && v !== undefined) es.onmessage?.({ data: JSON.stringify(v) });
      }, 0);
    }
    return es;
  },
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
const F_KEYS = ['srcPipe', 'srcDb', 'srcSchema', 'srcTable', 'srcCol', 'tgtDb', 'tgtSchema', 'tgtTable', 'tgtCol'];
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
  Object.keys(streams).forEach((k) => delete streams[k]);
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
  const revalidate = (name) => [...host.querySelectorAll('tbody tr')].find((r) => r.textContent.includes(name))
    .querySelector('[aria-label="Re-validate"]');

  it('blocks HAQ until the server has its connection, and says why', async () => {
    await open('/dqe?check=IT_Checks');
    expect(revalidate('ORDERS').disabled).toBe(false);
    expect(revalidate('PRODUCTS').disabled).toBe(true); // HAQ is MariaDB, no HAQ config on this server
    expect(revalidate('PRODUCTS').dataset.tip).toBe('No MariaDB connection is configured for HAQ_DB');
  });

  it('re-validates a table in the database the run read it from', async () => {
    routes['/dq/validation_report'] = report([{ ...table('LIFT_DB', 'INTAKE', 'CRITICAL'), _source_database: 'LIFT_INTAKE' }]);
    routes['/dq/oracle_connections'] = { configured: [], has_default: true, sources: ['Lift'] };
    routes['/dq/validate_single_table'] = { validation_result: { status: 'PASSED' } };
    await open('/dqe?check=IT_Checks');
    act(() => revalidate('INTAKE').click());
    await flush();
    expect(bodies['/dq/validate_single_table']).toMatchObject({ table_name: 'INTAKE', source_database: 'LIFT_INTAKE' });
  });

  it('offers it for HAQ once the server has its connection', async () => {
    routes['/dq/oracle_connections'] = { configured: [], has_default: true, sources: ['HAQ'] };
    await open('/dqe?check=IT_Checks');
    expect(revalidate('PRODUCTS').disabled).toBe(false);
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
    expect(cta().dataset.tip).toContain('No MariaDB connection');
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

describe('IT Checks run dialog', () => {
  const foot = (label) => [...host.querySelectorAll('.modal.show .rx-foot button')].find((b) => b.textContent.trim() === label);
  const pick = (...names) => names.forEach((n) => act(() => {
    [...host.querySelectorAll('.rx-node-s')].find((o) => o.querySelector('.tx b').textContent === n).click();
  }));
  const rail = () => [...host.querySelectorAll('.rx-src')];
  const railOf = (name) => rail().find((r) => r.querySelector('.tx b').textContent === name);
  const showSource = (name) => act(() => railOf(name).querySelector('.rx-src-b').click());
  const pane = () => host.querySelector('.rx-pane');
  // the filter tabs carry the counts
  const tabs = () => Object.fromEntries([...pane().querySelectorAll('.rx-tabs button')].map((b) => [b.firstChild.nodeType === 3 ? b.firstChild.data : b.childNodes[1].data, b.querySelector('b').textContent]));
  const tab = (name) => [...pane().querySelectorAll('.rx-tabs button')].find((b) => b.textContent.startsWith(name));
  const rows = () => [...pane().querySelectorAll('.rx-row')].map((li) => [...li.querySelectorAll('.nm, .st i')].map((e) => e.textContent).join(' | '));
  const pipes = () => [...host.querySelectorAll('.rx-p')].map((b) => [...b.children].map((e) => e.textContent).join(' | '));
  const pipe = (name) => [...host.querySelectorAll('.rx-p')].find((b) => b.querySelector('b').textContent === name);
  const startLabel = () => host.querySelector('.rx-foot .rx-go').textContent.trim();

  it('offers all four sources; picking any enables the review and the start', async () => {
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    const opts = [...host.querySelectorAll('.rx-node-s')];
    expect(opts.map((o) => o.querySelector('.tx b').textContent)).toEqual(['Insight7', 'RIMDocs', 'HAQ', 'Lift']);
    expect(opts[2].querySelector('.tx span').textContent).toBe('MariaDB');
    expect(opts[3].querySelector('.tx span').textContent).toBe('SQL Server');
    expect(host.querySelector('.rx-steps li.now').textContent).toBe('Sources');
    expect(host.querySelector('.rx-target').textContent).toBe('Pick your sourcesTheir tables gather here to be checked against Snowflake');
    expect(foot('Review tables').disabled).toBe(true);
    expect(foot('Start without review').disabled).toBe(true);
    pick('HAQ');
    expect(opts[2].getAttribute('aria-pressed')).toBe('true');
    expect(opts.filter((o) => o.classList.contains('on')).length).toBe(1);
    expect(foot('Review tables').disabled).toBe(false);
    act(() => button('Select all').click());
    expect(host.querySelector('.rx-note').textContent).toContain('4 sources run side by side.');
    act(() => button('Clear').click());
    expect(foot('Review tables').disabled).toBe(true);
  });

  it("shows each source's last full run and how many of its tables are in sync", async () => {
    routes['/dq/validation_report_dates'] = { runs: [
      { load_date: '2026-11-19 12:00:00.000', database: 'RIMDocs', tables: 3, studio: true, pipeline: 'RDH_RIM_one' },
      { load_date: '2026-11-19 10:00:00.000', database: 'Insight7', tables: 240 },
      { load_date: '2026-11-18 10:00:00.000', database: 'RIMDocs', tables: 180 },
    ] };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    const card = (n) => [...host.querySelectorAll('.rx-node-s')].find((o) => o.querySelector('.tx b').textContent === n);
    expect(card('Insight7').querySelector('.when').getAttribute('data-tip')).toBe('240 tables in its last full run');
    // a one-pipeline Pipeline Studio save isn't the source's last run
    expect(card('RIMDocs').querySelector('.when').getAttribute('data-tip')).toBe('180 tables in its last full run');
    expect(card('Lift').querySelector('.when').textContent).toBe('Never run from here');
    expect(card('Insight7').querySelector('.fig b').textContent).toBe('50%'); // ORDERS passed, LINES critical
    expect(card('Lift').querySelector('.fig').textContent).toBe('-no results yet');
    // the color key names only the results on screen
    expect([...host.querySelectorAll('.rx-key span')].map((k) => k.textContent)).toEqual(['Passed', 'Critical', 'No result yet']);
    act(() => { card('Insight7').click(); card('RIMDocs').click(); });
    expect(host.querySelector('.rx-target .cap').textContent).toBe('tables to check against Snowflake');
    // the figure counts up to what's heading into Snowflake
    await vi.waitFor(() => expect(host.querySelector('.rx-target .big').textContent).toBe('420'), { timeout: 4000 });
  });

  it('shows where every table is before anything runs, then starts only what could be reviewed', async () => {
    routes['plan:haq'] = {
      type: 'plan', db: 'haq', label: 'HAQ', source_type: 'MariaDB',
      pipelines: [
        { pipeline_number: 1, pipeline_name: 'RDH_HAQ_full', status: 'READY', source_database: 'HAQ', source_schema: 'HAQ',
          snowflake_database: 'RID_PROD', snowflake_schema: 'HAQ_CORE',
          tables: [{ source: 'ALERT', snowflake: 'RDH_HAQ_ALERT', in_source: true, in_snowflake: true },
            { source: 'USERS', snowflake: 'RDH_HAQ_USERS', in_source: true, in_snowflake: false }] },
        { pipeline_number: 2, pipeline_name: 'RDH_HAQ_broken', status: 'ERROR', error: 'Missing table-list configuration' },
      ],
    };
    routes['plan:lift'] = { type: 'error', message: "Couldn't review Lift: Login failed" };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('HAQ', 'Lift');
    act(() => foot('Review tables').click());
    expect(host.querySelector('.modal.show h3').textContent).toBe('Review what will be validated');
    expect(host.querySelector('.rx-steps li.now').textContent).toBe('Review');
    expect(pane().textContent).toContain('listing every table');
    expect(pane().querySelector('.rx-scan b').textContent).toMatch(/^Reading HAQ \d+s$/);
    expect(railOf('HAQ').className).toContain('scan');
    expect(foot('Start validation').disabled).toBe(true);
    await flush();
    expect(railOf('HAQ').className).toContain('ok');
    expect(railOf('HAQ').querySelector('.tx > span').textContent).toBe('2 tables, 1 pipeline');
    expect(tabs()).toEqual({ All: '2', 'Not in Snowflake': '1' }); // nothing missing in MariaDB: no tab for it
    expect(pipes()).toEqual(['All pipelines | 2', "RDH_HAQ_full | 2 | 1 not found", "RDH_HAQ_broken | Can't run"]);
    expect(pane().querySelector('.rx-grp .rx-route').textContent).toBe('MariaDB HAQSnowflake RID_PROD.HAQ_CORE'); // database = schema: shown once
    expect(rows()).toEqual(['ALERT | RDH_HAQ_ALERT | Found', 'USERS | RDH_HAQ_USERS | Not in Snowflake']);
    expect(pane().querySelector('.rx-cant').textContent).toContain('Missing table-list configuration');
    // one pipeline at a time
    act(() => pipe('RDH_HAQ_broken').click());
    expect(pane().querySelector('h4').textContent).toBe('RDH_HAQ_broken');
    expect(rows()).toEqual([]);
    expect(pane().querySelector('.rx-cant').textContent).toContain('Missing table-list configuration');
    expect(railOf('Lift').className).toContain('bad');
    expect(railOf('Lift').querySelector('.rx-sw')).toBe(null); // can't run: nothing to switch on
    showSource('Lift');
    expect(pane().querySelector('.rx-fail').textContent).toContain("Couldn't review Lift: Login failed");
    expect(host.querySelector('.rx-sum').textContent).toBe('HAQ · 2 tables. 1 not in Snowflake, reported as Not found');
    expect(startLabel()).toBe('Start validation'); // HAQ only
    act(() => foot('Start validation').click());
    expect(calls).toContain('/api/run-it-validation?db=haq');
    expect(calls).not.toContain('/api/run-it-validation?db=lift');
    expect(host.querySelector('.modal.show')).toBe(null);
  });

  it('moves focus into the dialog, keeps it there, follows the step and gives it back on close', async () => {
    routes['plan:haq'] = { type: 'plan', db: 'haq', pipelines: [
      { pipeline_number: 1, pipeline_name: 'p', status: 'READY', tables: [{ source: 'A', snowflake: 'A', in_source: true, in_snowflake: true }] }] };
    // jsdom lays nothing out; give every element a box so the dialog can tell what's on screen
    const rects = vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}]);
    const settle = () => act(() => new Promise((r) => setTimeout(r, 60)));
    await open('/dqe?check=IT_Checks');
    const opener = button('Run validation');
    act(() => opener.focus());
    act(() => opener.click());
    await settle();
    expect(document.activeElement.className).toContain('rx-node-s'); // the first source
    const dialog = host.querySelector('.modal.rx');
    expect(dialog.getAttribute('aria-labelledby')).toBe('rx-title');
    const tab = (shift = false) => act(() => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true })));
    act(() => foot('Select all').focus());
    tab(); // last enabled control: wraps to the first, never to the page behind
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close');
    tab(true);
    expect(document.activeElement.textContent.trim()).toBe('Select all');
    pick('HAQ');
    act(() => foot('Review tables').click());
    await flush();
    await settle();
    expect(document.activeElement).toBe(railOf('HAQ').querySelector('.rx-src-b'));
    expect(host.querySelector('.rx-sr').textContent).toBe('HAQ is ready: 1 table in 1 pipeline');
    act(() => host.querySelector('.modal.rx [aria-label="Close"]').click());
    await settle();
    expect(document.activeElement).toBe(opener);
    rects.mockRestore();
  });

  it('reviews a source that failed again, on request', async () => {
    routes['plan:haq'] = { type: 'error', message: "Couldn't review HAQ: timeout" };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('HAQ');
    act(() => foot('Review tables').click());
    await flush();
    expect(pane().querySelector('.rx-fail').textContent).toContain('timeout');
    routes['plan:haq'] = { type: 'plan', db: 'haq', label: 'HAQ', pipelines: [
      { pipeline_number: 1, pipeline_name: 'p', status: 'READY', tables: [{ source: 'A', snowflake: 'A', in_source: true, in_snowflake: true }] }] };
    calls.length = 0;
    act(() => [...pane().querySelectorAll('button')].find((b) => b.textContent === 'Review again').click());
    expect(calls).toEqual(['/api/it-validation-plan#haq']);
    expect(pane().querySelector('.rx-scan')).not.toBeNull(); // reading it again
    await flush();
    expect(rows()).toEqual(['A | A | Found']);
    expect(pane().querySelector('.rx-fine').textContent).toBe('Every table is on both sides');
    expect(foot('Start validation').disabled).toBe(false);
  });

  it('runs only the reviewed sources left switched on', async () => {
    const plan = (db) => ({ type: 'plan', db, pipelines: [
      { pipeline_number: 1, pipeline_name: `${db}_p`, status: 'READY', tables: [{ source: 'A', snowflake: 'A', in_source: true, in_snowflake: true }] }] });
    routes['plan:haq'] = plan('haq');
    routes['plan:rimdocs'] = plan('rimdocs');
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('RIMDocs', 'HAQ');
    act(() => foot('Review tables').click());
    await flush();
    expect(startLabel()).toBe('Start 2 side by side');
    expect(host.querySelector('.rx-sum').textContent).toBe('RIMDocs + HAQ · 2 tables');
    act(() => railOf('RIMDocs').querySelector('.rx-sw input').click());
    expect(startLabel()).toBe('Start validation');
    expect(host.querySelector('.rx-sum').textContent).toBe('HAQ · 1 table');
    act(() => foot('Start validation').click());
    expect(calls).toContain('/api/run-it-validation?db=haq');
    expect(calls).not.toContain('/api/run-it-validation?db=rimdocs');
  });

  it('draws one cell per table and jumps to their row, even one far down or searched away', async () => {
    const tables = Array.from({ length: 400 }, (_, i) => ({ source: `T${i}`, snowflake: `T${i}`, in_source: true, in_snowflake: i !== 380 }));
    routes['plan:haq'] = { type: 'plan', db: 'haq', label: 'HAQ', source_type: 'MariaDB', pipelines: [
      { pipeline_number: 1, pipeline_name: 'big', status: 'READY', tables },
      { pipeline_number: 2, pipeline_name: 'broken', status: 'ERROR', error: 'no config' }] };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('HAQ');
    act(() => foot('Review tables').click());
    await flush();
    const cells = [...pane().querySelectorAll('.rx-map i')];
    expect(cells.length).toBe(400); // the pipeline that can't run has no tables to show
    expect(cells.filter((c) => c.classList.contains('bad')).map((c) => c.dataset.tip)).toEqual(['T380: not in Snowflake']);
    expect(cells[0].dataset.tip).toBe('T0: found on both sides');
    act(() => tab('Not in Snowflake').click());
    expect(cells.filter((c) => !c.classList.contains('dim')).map((c) => c.dataset.tip)).toEqual(['T380: not in Snowflake']);
    act(() => tab('All').click());
    expect(rows().length).toBe(300);
    expect(pane().querySelector('.rx-more').textContent).toBe('Show all 400 tables');
    act(() => cells[380].click());
    expect(rows().length).toBe(400);
    expect([...pane().querySelectorAll('.rx-row.hit')].map((l) => l.querySelector('.nm').textContent)).toEqual(['T380']);
  });

  it('finds tables by name and narrows to one kind', async () => {
    routes['plan:lift'] = {
      type: 'plan', db: 'lift', label: 'Lift', pipelines: [
        { pipeline_number: 1, pipeline_name: 'views', status: 'READY', source_database: 'LIFT', source_schema: 'dbo', tables: [
          { source: 'vw_A', snowflake: 'VW_A', in_source: true, in_snowflake: true },
          { source: 'vw_B', snowflake: 'VW_B', in_source: false, in_snowflake: false },
          { source: 'vw_C', snowflake: 'VW_C', in_source: true, in_snowflake: true, source_database: 'LIFT_INTAKE' }] },
        { pipeline_number: 2, pipeline_name: 'clean', status: 'READY', tables: [{ source: 'x', snowflake: 'X', in_source: true, in_snowflake: true }] }] };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Review tables').click());
    await flush();
    expect(tabs()).toEqual({ All: '4', 'Not in Snowflake': '1', 'Not in SQL Server': '1', 'From another database': '1' });
    expect(pipes()[1]).toBe('views | 3 | 1 not found'); // missing on both sides is still one table
    const missing = 'vw_B | VW_B | Not in Snowflake | Not in SQL Server';
    act(() => tab('Not in SQL Server').click());
    expect(rows()).toEqual([missing]);
    act(() => tab('From another').click());
    expect(rows()).toEqual(['vw_C | VW_C | From LIFT_INTAKE']);
    act(() => tab('Not in Snowflake').click());
    // a pipeline without any of that kind falls back to all of its tables
    act(() => pipe('clean').click());
    expect(tabs()).toEqual({ All: '1' });
    expect(rows()).toEqual(['x | X | Found']);
    act(() => pipe('All pipelines').click());
    expect(rows()).toEqual([missing]);
    const q = pane().querySelector('.rx-q input');
    const type = (v) => act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(q, v); q.dispatchEvent(new Event('input', { bubbles: true })); });
    type('vw_b');
    expect(rows()).toEqual([missing]);
    type('nope');
    expect(rows()).toEqual([]);
    expect(pane().querySelector('.rx-none').textContent).toContain('No table matches "nope" in "Not in Snowflake".');
    act(() => pane().querySelector('.rx-none button').click());
    expect(rows().length).toBe(4);
  });

  it('never calls a table found when a side could not be listed', async () => {
    routes['plan:haq'] = { type: 'plan', db: 'haq', label: 'HAQ', source_type: 'MariaDB', pipelines: [
      { pipeline_number: 1, pipeline_name: 'P', status: 'READY', notes: ["Couldn't list the tables in Snowflake D.S"], tables: [
        { source: 'A', snowflake: 'A', in_source: true, in_snowflake: null }, { source: 'B', snowflake: 'B', in_source: null, in_snowflake: true }] },
      { pipeline_number: 2, pipeline_name: 'Q', status: 'READY', query_based: true, tables: [{ source: 'SQL query', snowflake: 'C', in_source: null, in_snowflake: true }] }] };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('HAQ');
    act(() => foot('Review tables').click());
    await flush();
    expect(tabs()).toEqual({ All: '3', 'Not checked': '2' });
    expect(pane().querySelector('.rx-fine')).toBeNull();
    expect(rows()).toEqual(['A | A | Snowflake not checked', 'B | B | MariaDB not checked', 'SQL query | C | Found']);
    expect(pipes()[1]).toBe('P | 2 | 2 not checked');
    expect([...pane().querySelectorAll('.rx-map i')].map((c) => c.className)).toEqual(['none', 'none', '']);
    expect(host.querySelector('.rx-foot').textContent).toContain('2 not checked');
    act(() => pane().querySelector('.rx-warn button').click());
    expect(host.querySelector('.rx-warn-box.show').textContent).toBe("Couldn't list the tables in Snowflake D.S");
  });

  it('says the Lift pipelines were read from StreamSets just now, and which ones could not be', async () => {
    routes['plan:lift'] = {
      type: 'plan', db: 'lift', label: 'Lift', source_type: 'SQL Server',
      origin: { kind: 'streamsets', selection: 'RND_RID_Lift_*', matched: 3, extracted: 2 },
      pipelines: [
        { pipeline_number: 1, pipeline_name: 'RND_RID_Lift_Views', status: 'READY', source_database: 'LIFT', source_schema: 'dbo',
          snowflake_database: 'RID_PROD', snowflake_schema: 'LIFT_STG', tables: [{ source: 'vw_A', snowflake: 'VW_A', in_source: true, in_snowflake: true },
            { source: 'vw_B', snowflake: 'VW_B', in_source: true, in_snowflake: true, source_database: 'LIFT_INTAKE' }] },
        { pipeline_number: 2, pipeline_name: 'RND_RID_Lift_Intake', status: 'READY', source_database: 'LIFT_INTAKE', source_schema: 'dbo', other_schemas: ['hr', 'ops'],
          snowflake_database: 'RID_PROD', snowflake_schema: 'LIFT_CORE', tables: [{ source: 'intake', snowflake: 'INTAKE', in_source: true, in_snowflake: true }] },
        { pipeline_number: 'x1', pipeline_name: 'RND_RID_Lift_CDC', status: 'ERROR', tables: [], error: "Couldn't read it from StreamSets: 401 Unauthorized" },
      ],
    };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Review tables').click());
    await flush();
    expect(host.querySelector('.rx-origin').textContent).toBe('2 of 3 read live from StreamSets');
    expect(tabs()).toEqual({ All: '3', 'From another database': '1' });
    expect(pane().querySelector('.rx-top .rx-route').textContent).toBe("SQL Server to Snowflake, 2 pipelines and 1 that can't run");
    // a table read from the other database says which, the rest don't
    expect(rows()).toEqual(['vw_A | VW_A | Found', 'vw_B | VW_B | From LIFT_INTAKE', 'intake | INTAKE | Found']);
    expect(pane().querySelectorAll('.rx-warn').length).toBe(1);
    act(() => pane().querySelector('.rx-warn button').click());
    expect(host.querySelector('.rx-warn-box.show').textContent).toBe('Only dbo is validated. This pipeline also reads hr, ops.');
    expect(pane().textContent).toContain("Couldn't read it from StreamSets: 401 Unauthorized");
    expect(foot('Start validation').disabled).toBe(false);
  });

  it('says which pipelines were added from earlier runs, and which could not be', async () => {
    const tbl = [{ source: 'A', snowflake: 'A', in_source: true, in_snowflake: true }];
    routes['plan:lift'] = {
      type: 'plan', db: 'lift', label: 'Lift', source_type: 'SQL Server',
      origin: { kind: 'file', path: 'x.json', matched: 2, extracted: 1, stale: [{ name: 'RND_INTAKE', reason: '401 Unauthorized' }], added: [{ id: 'c', name: 'RDH_CDC' }], not_added: [{ name: 'RDH_OLD', reason: "it isn't in StreamSets any more" }] },
      pipelines: ['RDH_CDC', 'RND_INTAKE'].map((n, i) => ({ pipeline_number: i + 1, pipeline_name: n, status: 'READY', tables: tbl })),
    };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Review tables').click());
    await flush();
    expect(host.querySelector('.rx-origin').textContent).toBe('1 of 2 read live from StreamSets');
    expect(host.querySelector('.rx-review .rx-warn-box.show')).toBeNull(); // only icons until asked
    const warn = (el) => el.querySelector('.rx-warn button');
    act(() => warn(host.querySelector('.rx-src-h')).click());
    const said = host.querySelector('.rx-review .rx-warn-box.show').textContent;
    expect(said).toContain('1 pipeline not read from StreamSets. The copy saved in the Lift report file is used, which can be old.RND_INTAKE: 401 Unauthorized');
    expect(said).toContain("1 pipeline added for you. It isn't in the Lift report file, but earlier runs validated it.RDH_CDC");
    expect(said).toContain("1 pipeline from earlier runs left out.RDH_OLD: it isn't in StreamSets any more");
    act(() => document.dispatchEvent(new Event('pointerdown')));
    expect(host.querySelector('.rx-review .rx-warn-box.show')).toBeNull();
    // and each pipeline has its own
    const notes = [...pane().querySelectorAll('.rx-grp')].map((el) => { act(() => warn(el).focus()); return el.querySelector('.rx-warn-box.show').textContent; });
    expect(notes[0]).toBe("Added for you. It isn't in the Lift report file, but earlier runs validated it.");
    expect(notes[1]).toContain('Not read from StreamSets.');
    act(() => warn(pane().querySelectorAll('.rx-grp')[1]).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(host.querySelector('.rx-review .rx-warn-box.show')).toBeNull();
    expect(host.querySelector('.rx-steps li.now').textContent).toBe('Review'); // Esc closed the note, not the review
    expect(foot('Start validation').disabled).toBe(false);
  });

  it('shows what the server is doing while a source is read', async () => {
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Review tables').click());
    const say = (step, state, more) => act(() => streams['/api/it-validation-plan'].onmessage({ data: JSON.stringify({ type: 'step', step, state, ...more }) }));
    const todo = () => [...pane().querySelectorAll('.rx-todo li')].map((li) => `${li.className}: ${li.textContent}`);
    say('runs', 'now');
    expect(todo()).toEqual(['now: Checking earlier runs', 'wait: Connect to SQL Server', 'wait: Connect to Snowflake', 'wait: List the tables']);
    say('runs', 'done', { pipelines: 2 });
    say('streamsets', 'now', { of: 1 });
    say('streamsets', 'done', { pipelines: 1, of: 1 });
    say('source', 'done');
    say('snowflake', 'now');
    expect(pane().querySelector('.end.src .mark.done')).not.toBeNull();
    expect(pane().querySelector('.wire.sf').className).toContain('now');
    say('snowflake', 'done');
    say('tables', 'now', { tables: 204, done: 1, of: 2 });
    expect(todo()).toEqual(['done: Checked earlier runs2 pipelines known', 'done: Read from StreamSets1 pipeline', 'done: Connected to SQL Server',
      'done: Connected to Snowflake', 'now: Listing the tables204 so far, 1 of 2 pipelines']);
    expect(host.querySelector('.rx-foot').textContent).toContain('Waiting for the review');
  });

  it('moves between the steps from the crumbs', async () => {
    const step = (n) => [...host.querySelectorAll('.rx-steps button')].find((b) => b.textContent === n);
    const now = () => host.querySelector('.rx-steps li.now').textContent;
    routes['plan:haq'] = { type: 'plan', db: 'haq', label: 'HAQ', pipelines: [
      { pipeline_number: 1, pipeline_name: 'p', status: 'READY', tables: [{ source: 'A', snowflake: 'A', in_source: true, in_snowflake: true }] }] };
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('HAQ');
    expect(step('Run').disabled).toBe(true); // never starts a run from the first step
    act(() => step('Review').click());
    expect(now()).toBe('Review');
    expect(step('Run').disabled).toBe(true); // still reading
    await flush();
    act(() => step('Sources').click());
    expect(now()).toBe('Sources');
    act(() => step('Review').click());
    await flush();
    calls.length = 0;
    act(() => step('Run').click());
    expect(calls).toContain('/api/run-it-validation?db=haq');
  });

  it('offers Run again once a run is over, and starts the same sources', async () => {
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('RIMDocs');
    act(() => foot('Start without review').click());
    const dockFoot = () => [...host.querySelectorAll('.dock-foot button')].map((b) => b.textContent.trim());
    expect(dockFoot()).not.toContain('Run again'); // still running
    act(() => streams['/api/run-it-validation?db=rimdocs'].onmessage({ data: JSON.stringify({ type: 'done', returncode: -15, stopped: true }) }));
    await flush();
    expect(host.querySelector('.dock-head b').textContent).toBe('Validation stopped');
    expect(dockFoot()).toEqual(['Dismiss', 'Run again', 'Load new results']);
    calls.length = 0;
    act(() => [...host.querySelectorAll('.dock-foot button')].find((b) => b.textContent.trim() === 'Run again').click());
    expect(calls).toContain('/api/run-it-validation?db=rimdocs');
    expect(host.querySelector('.dock-head b').textContent).toBe('Validation running');
  });

  it('keeps Critical tables out of Errors: Errors is for a run that went wrong', async () => {
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('RIMDocs');
    act(() => foot('Start without review').click());
    const es = streams['/api/run-it-validation?db=rimdocs'];
    [
      '    🚨 [1/3] CD_CLINICAL_S - CRITICAL',
      '    🟡 [2/3] CD_LIT_REF_S - WARNING',
      '    ⚠️ [3/3] CD_BROKEN - ERROR',
      '❌ Failed to connect to Snowflake',
    ].forEach((message, i) => act(() => es.onmessage({ data: JSON.stringify({ type: 'output', message, seq: i + 1, timestamp: '2026-12-16T13:32:47Z' }) })));
    await flush();
    act(() => button('Show log').click());
    const tabs = Object.fromEntries([...host.querySelectorAll('.log-bar .seg-ctl button')].map((b) => [b.firstChild.textContent, b.querySelector('.n').textContent]));
    expect(tabs).toEqual({ All: '4', Errors: '2', Critical: '1', Warnings: '1', Tables: '3' });
    expect(host.querySelector('.log-jump').textContent).toBe('2 errors');
    act(() => [...host.querySelectorAll('.log-bar .seg-ctl button')].find((b) => b.firstChild.textContent === 'Errors').click());
    expect([...host.querySelectorAll('.log .lg')].map((r) => r.textContent.replace(/^\d\d:\d\d:\d\d/, ''))).toEqual(['ErrorCD_BROKEN3/3', '❌ Failed to connect to Snowflake']);
  });

  it('asks before stopping in the page, not with a browser dialog', async () => {
    const native = vi.spyOn(window, 'confirm');
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Start without review').click());
    const stopBtn = () => [...host.querySelectorAll('.dock-foot button')].find((b) => b.textContent.includes('Stop validation'));
    act(() => stopBtn().click());
    const ask = host.querySelector('.modal.ask.show');
    expect(ask.querySelector('h3').textContent).toBe('Stop the validation?');
    expect(document.activeElement.textContent).toBe('Stop validation'); // focus on the action, Esc / Cancel back out
    act(() => [...ask.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click());
    expect(host.querySelector('.modal.ask.show')).toBe(null);
    expect(calls.some((c) => c.startsWith('/api/stop-it-validation'))).toBe(false);
    act(() => stopBtn().click());
    act(() => [...host.querySelectorAll('.modal.ask.show button')].find((b) => b.textContent === 'Stop validation').click());
    await flush();
    expect(calls).toContain('/api/stop-it-validation?db=lift');
    expect(native).not.toHaveBeenCalled();
    native.mockRestore();
  });

  it("uses the page's own tooltips, not the browser's", async () => {
    await open('/dqe?check=IT_Checks');
    expect([...host.querySelectorAll('.itc [title]')].map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
    expect(host.querySelectorAll('.itc [data-tip]').length).toBeGreaterThan(0);
  });

  it('keeps a tooltip in step with the element under the pointer', async () => {
    await open('/dqe?check=IT_Checks');
    const el = host.querySelector('.itc [data-tip]');
    const tip = () => host.querySelector('.hovertip');
    act(() => el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(tip().className).toContain('show');
    act(() => el.setAttribute('data-tip', 'Changed while shown'));
    await flush(2);
    expect(tip().textContent).toBe('Changed while shown');
    act(() => el.removeAttribute('data-tip'));
    await flush(2);
    expect(tip().className).not.toContain('show');
  });

  it('can skip the review', async () => {
    await open('/dqe?check=IT_Checks');
    act(() => button('Run validation').click());
    pick('Lift');
    act(() => foot('Start without review').click());
    expect(calls).toContain('/api/run-it-validation?db=lift');
    expect(calls.some((c) => c.startsWith('/api/it-validation-plan'))).toBe(false);
  });
});

describe('IT Checks cascading filters', () => {
  const t = (src, pipe, srcDb, schema, name, sfDb, sfSchema, cols) => ({
    pipe, row: { ...table(src, name), _source_database: srcDb, _source_schema: schema, _snowflake_database: sfDb, _snowflake_schema: sfSchema,
      column_statistics: cols.map((c) => ({ column_name: c })) },
  });
  const ROWS = [
    t('LIFT_PROD', 'Lift_Views', 'LIFT', 'dbo', 'VW_A', 'RID_PROD', 'LIFT_STG', ['ID', 'NAME']),
    t('LIFT_PROD', 'Lift_Views', 'LIFT', 'dbo', 'VW_B', 'RID_PROD', 'LIFT_STG', ['ID']),
    t('LIFT_PROD', 'Lift_Intake', 'LIFT_INTAKE', 'dbo', 'INTAKE', 'RID_PROD', 'LIFT_CORE', ['ID', 'DATE']),
    t('INSIGHT7_DB', 'Insight_MGR', 'QNA', 'MGR', 'ORDERS', 'DEV_RAW', 'MGR_CORE', ['ID']),
  ];
  const byPipe = (rows) => ({
    report_data: { pipeline_results: [...new Set(rows.map((r) => r.pipe))].map((pipe) => ({
      pipeline_name: pipe, validation_results: { table_validations: rows.filter((r) => r.pipe === pipe).map((r) => r.row) } })) },
    runs_merged: 1,
  });
  const shown = () => [...host.querySelectorAll('tbody tr:not(.skel)')].map((r) => r.querySelector('td:nth-child(2) b').textContent);
  const openFilters = () => act(() => [...host.querySelectorAll('button')].find((b) => b.textContent.startsWith('Filters')).click());
  const group = (side) => host.querySelectorAll('.fgroup')[side === 'src' ? 0 : 1];
  const ms = (label, side) => [...group(side).querySelectorAll('.ms')].find((m) => m.querySelector('label').textContent === label);
  const optionsOf = (label, side) => {
    act(() => ms(label, side).querySelector('.ms-btn').click());
    const out = [...ms(label, side).querySelectorAll('.ms-opt')].map((o) => [o.querySelector('.ms-v').textContent, o.querySelector('.ms-n').textContent]);
    act(() => ms(label, side).querySelector('.ms-btn').click());
    return out;
  };

  beforeEach(() => { routes['/dq/validation_report'] = byPipe(ROWS); });

  it('narrows the source lists by a Snowflake pick and the Snowflake lists by a source pick, with counts', async () => {
    await open('/dqe?check=IT_Checks&tgtSchema=LIFT_STG');
    expect(shown().sort()).toEqual(['VW_A', 'VW_B']);
    openFilters();
    expect(optionsOf('Pipeline', 'src')).toEqual([['Lift_Views', '2']]);
    expect(optionsOf('Database', 'src')).toEqual([['LIFT', '2']]);
    expect(group('src').querySelector('.hint-pill').textContent).toBe('Narrowed by Snowflake picks');
    expect(group('tgt').querySelector('.hint-pill')).toBeNull();
    // a list still offers its own other values (OR within a filter)
    expect(optionsOf('Schema', 'tgt')).toEqual([['LIFT_CORE', '1'], ['LIFT_STG', '2'], ['MGR_CORE', '1']]);
    expect(host.querySelector('.filters-foot').textContent).toContain('2 tables match');
  });

  it('picking a value narrows the rest and goes in the link', async () => {
    await open('/dqe?check=IT_Checks');
    openFilters();
    expect(optionsOf('Pipeline', 'src').map(([v]) => v)).toEqual(['Insight_MGR', 'Lift_Intake', 'Lift_Views']);
    act(() => ms('Pipeline', 'src').querySelector('.ms-btn').click());
    const opt = [...ms('Pipeline', 'src').querySelectorAll('.ms-opt')].find((o) => o.textContent.startsWith('Lift_Intake'));
    act(() => opt.click());
    await flush();
    expect(params().getAll('srcPipe')).toEqual(['Lift_Intake']);
    expect(shown()).toEqual(['INTAKE']);
    expect(optionsOf('Database', 'tgt')).toEqual([['RID_PROD', '1']]);
    expect(optionsOf('Schema', 'tgt')).toEqual([['LIFT_CORE', '1']]);
    expect([...host.querySelectorAll('.active-chips .chip em')].map((e) => e.textContent)).toEqual(['Pipeline']);
  });

  it('drops picks that no table has together (a pasted link), keeping the rest', async () => {
    await open('/dqe?check=IT_Checks&srcPipe=Insight_MGR&tgtSchema=LIFT_STG&srcDb=LIFT');
    expect(params().getAll('srcPipe')).toEqual([]);
    expect(params().getAll('srcDb')).toEqual(['LIFT']);
    expect(params().getAll('tgtSchema')).toEqual(['LIFT_STG']);
    expect(shown().sort()).toEqual(['VW_A', 'VW_B']);
  });

  it('a source pick above the table narrows the lists too', async () => {
    await open('/dqe?check=IT_Checks&db=Insight7');
    openFilters();
    expect(optionsOf('Pipeline', 'src')).toEqual([['Insight_MGR', '1']]);
  });

  it('columns wait for a table, then list only that table\'s columns', async () => {
    await open('/dqe?check=IT_Checks');
    openFilters();
    expect(ms('Columns', 'src').querySelector('.ms-btn').disabled).toBe(true);
    expect(ms('Columns', 'src').textContent).toContain('Pick table first');
    await open('/dqe?check=IT_Checks&srcTable=INTAKE');
    openFilters();
    expect(optionsOf('Columns', 'src')).toEqual([['DATE', '1'], ['ID', '1']]);
  });

  it('clears every filter at once', async () => {
    await open('/dqe?check=IT_Checks&srcPipe=Lift_Views&tgtTable=VW_A');
    expect(shown()).toEqual(['VW_A']);
    openFilters();
    act(() => [...host.querySelectorAll('.filters-foot button')].find((b) => b.textContent === 'Clear filters').click());
    await flush();
    expect(F_KEYS.every((k) => !params().getAll(k).length)).toBe(true);
    expect(shown()).toHaveLength(4);
  });
});

describe('IT Checks source database', () => {
  const rows = () => [...host.querySelectorAll('tbody tr')];
  it('shows which pipeline and server a table came from, and exports them', async () => {
    routes['/dq/validation_report'] = report([
      { ...table('LIFT_PROD', 'INTAKE'), _source_schema: 'dbo', _source_database: 'LIFT_INTAKE', _source_server: 'opcits:1433', _pipeline_id: 'abc:its' },
      table('INSIGHT7_DB', 'ORDERS'), // a run from before these were saved
    ]);
    await open('/dqe?check=IT_Checks&table=LIFT_PROD%7Cdbo%7Cp%7CINTAKE');
    const drawer = host.querySelector('.drawer.show');
    expect(drawer.querySelector('.dr-end .s').textContent).toBe('LIFT_INTAKE.dbo · opcits:1433');
    const pipe = drawer.querySelector('.dr-pipe');
    expect(pipe.textContent).toBe('p');
    expect(pipe.getAttribute('data-tip')).toBe('StreamSets pipeline abc:its');

    let blob;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { blob = b; return 'blob:x'; });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    act(() => host.querySelector('[aria-label="Export CSV"]').click());
    const lines = (await blob.text()).replace(/^\ufeff/, '').split('\r\n');
    expect(lines[0].split(',').slice(0, 7)).toEqual(['source_db', 'pipeline_name', 'pipeline_id', 'source_server', 'source_database', 'source_schema', 'table_name']);
    const lift = lines.find((l) => l.includes('INTAKE'));
    expect(lift.split(',').slice(1, 7)).toEqual(['p', 'abc:its', 'opcits:1433', 'LIFT_INTAKE', 'dbo', 'INTAKE']);
    expect(lines.find((l) => l.includes('ORDERS')).split(',').slice(1, 4)).toEqual(['p', '', '']);
  });

  it('shows database.schema for the source, like Snowflake, and one name when both are the same', async () => {
    routes['/dq/validation_report'] = report([
      { ...table('LIFT_PROD', 'INTAKE'), _source_schema: 'dbo', _source_database: 'LIFT_INTAKE' },
      { ...table('HAQ_PROD', 'ALERT'), _source_schema: 'HAQ', _source_database: 'HAQ' },
      table('INSIGHT7_DB', 'ORDERS'), // a run from before the database was saved
    ]);
    await open('/dqe?check=IT_Checks');
    const sub = (name) => rows().find((r) => r.textContent.includes(name)).querySelector('small').textContent;
    expect(sub('INTAKE')).toBe('LIFT_INTAKE.dbo');
    expect(sub('ALERT')).toBe('HAQ');
    expect(sub('ORDERS')).toBe('S');
  });
});
