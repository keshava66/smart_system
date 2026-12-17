// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.matchMedia = (query) => ({ matches: !/max-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} });

const apiFetch = vi.fn();
const apiJson = vi.fn();
vi.mock('../src/utils/apiClient', () => ({ apiFetch: (...a) => apiFetch(...a), apiJson: (...a) => apiJson(...a) }));
const rbac = vi.hoisted(() => ({ manage: false }));
vi.mock('../src/context/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p) => p !== 'manageSystemLogs' || rbac.manage }),
}));
const msal = vi.hoisted(() => ({
  account: { homeAccountId: 'h', username: 'me@x.com' },
  acquireTokenSilent: null,
  acquireTokenRedirect: null,
}));
vi.mock('../src/config/msalInstance', () => ({
  msalInstance: {
    getActiveAccount: () => msal.account,
    getAllAccounts: () => [msal.account],
    acquireTokenSilent: (...a) => msal.acquireTokenSilent(...a),
    acquireTokenRedirect: (...a) => msal.acquireTokenRedirect(...a),
  },
}));

const { breadcrumbFor, titleForTrail } = await import('../src/config/tools');
const reporter = await import('../src/utils/errorReporter');
const { BreadcrumbProvider, default: Breadcrumbs } = await import('../src/components/Breadcrumbs');
const { default: SystemLogs } = await import('../src/pages/SystemLogs');

const flushAll = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};

describe('System Logs trail', () => {
  it('sits under Audit Log', () => {
    expect(breadcrumbFor('/audit/system', '').map((s) => s.label)).toEqual(['GRA-SmartHub', 'Audit Log', 'System Logs']);
    expect(titleForTrail(breadcrumbFor('/audit/system', ''))).toBe('System Logs · Audit Log · SmartHub');
  });
});

describe('errorReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: true, status: 200 });
  });
  afterEach(() => vi.useRealTimers());

  const sent = () => apiFetch.mock.calls.flatMap(([, init]) => JSON.parse(init.body).events);

  it('batches errors with what happened before, once per repeat window', async () => {
    reporter.addBreadcrumb('navigation', '/dqe');
    const err = new TypeError('x is undefined');
    reporter.reportError(err, { kind: 'react', componentStack: '\n    at Grid' });
    reporter.reportError(err, { kind: 'react', componentStack: '\n    at Grid' });
    reporter.reportApiFailure('get', 'https://host/api/dqe/runs/5?x=1', 502);
    reporter.reportApiFailure('POST', '/api/system-logs/client', 502);
    await vi.advanceTimersByTimeAsync(2100);

    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0][0]).toBe('/api/system-logs/client');
    expect(apiFetch.mock.calls[0][1].interactive).toBe(false);       // a report never sends anyone to sign in
    const events = sent();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: 'react', name: 'TypeError', message: 'x is undefined', component_stack: '\n    at Grid' });
    expect(events[0].breadcrumbs.at(-1)).toMatchObject({ type: 'navigation', text: '/dqe' });
    expect(events[0].age_ms).toBeGreaterThanOrEqual(0);
    expect(events[1]).toMatchObject({ kind: 'network', method: 'GET', api: '/api/dqe/runs/5', status: 502 });
  });

  it('keeps reports until the server takes them', async () => {
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    reporter.reportError(new Error('kept for later'));
    await vi.advanceTimersByTimeAsync(2100);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4100);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(sent().filter((e) => e.message === 'kept for later')).toHaveLength(2);
  });

  it('splits a large backlog into requests the server accepts', async () => {
    for (let i = 0; i < 12; i++) reporter.reportError(new Error(`long ${i} ${'x'.repeat(3000)}`));
    for (let i = 0; i < 12; i++) {
      const e = new Error(`big ${i}`);
      e.stack = `Error: big ${i}\n${'    at f (https://h/assets/a.js:1:1)\n'.repeat(700)}`;
      reporter.reportError(e);
    }
    await vi.advanceTimersByTimeAsync(2100);
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(300);
    const bodies = apiFetch.mock.calls.map(([, init]) => init.body);
    expect(bodies.length).toBeGreaterThan(1);
    expect(Math.max(...bodies.map((b) => new TextEncoder().encode(b).length))).toBeLessThanOrEqual(200_000);
    expect(sent()).toHaveLength(24);
  });

  it('names the page each report came from', async () => {
    window.history.pushState({}, '', '/dqe?check=IT_Checks');
    expect(reporter.currentPage()).toEqual({ name: 'Data Quality Engine › IT Checks', path: '/dqe?check=IT_Checks' });
    reporter.reportError(new Error('on a page'));
    await vi.advanceTimersByTimeAsync(2100);
    expect(sent().find((e) => e.message === 'on a page')).toMatchObject({ page: '/dqe?check=IT_Checks', page_name: 'Data Quality Engine › IT Checks' });
    window.history.pushState({}, '', '/');
  });

  it('leaves out API errors and aborts the app already handles', async () => {
    const ignored = Object.assign(new Error('nope'), { name: 'ApiError', status: 500 });
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: ignored }));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new DOMException('stop', 'AbortError') }));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new RangeError('real bug') }));
    await vi.advanceTimersByTimeAsync(2100);
    expect(sent().map((e) => e.message)).toEqual(['real bug']);
  });
});

describe('System Logs page', () => {
  let container;
  let root;
  const issue = {
    fingerprint: 'a'.repeat(32), source: 'backend', level: 'error', title: 'KeyError: doc_count', culprit: 'unstructured.py:_summarise',
    first_seen: new Date().toISOString(), last_seen: new Date().toISOString(), occurrences: 9, status: 'open', reopened_at: null,
    explained: false, events: 9, users: 2, trend: Array(24).fill(0).map((_, i) => (i > 20 ? 3 : 0)),
    pages: [{ page: 'Unstructured Explorer › RIMDocs', n: 7 }, { page: 'Outside the portal', n: 2 }], page_count: 2,
  };
  const summary = {
    range: '24h', start: new Date(Date.now() - 86400e3).toISOString(), bucket_seconds: 3600, open_issues: 1, new_issues: 1, regressed: 0,
    events: 9, backend: 9, frontend: 0, users: 2, pages: 2, series: { errors: Array(24).fill(1), warnings: Array(24).fill(0) },
    capture: { enabled: true, last_error: null }, ai: true, stored: { open: 1, resolved: 3, muted: 0 },
  };
  const detail = {
    ...issue, events_in_range: 9, events_kept: 12, users: 2, samples: 1, places: [{ place: '/api/unstructured/{doc}/summary', n: 9 }],
    pages: [
      { page: 'Unstructured Explorer › RIMDocs', n: 7, users: 2, last_seen: issue.last_seen, path: '/unstructured-explorer?doctype=rimdocs' },
      { page: 'Outside the portal', n: 2, users: 0, last_seen: issue.last_seen, path: '' },
    ],
    people: [
      { email: 'a.smith@x.com', n: 5, first_seen: issue.first_seen, last_seen: issue.last_seen, pages: ['Unstructured Explorer › RIMDocs'] },
      { email: 'r.mehta@x.com', n: 2, first_seen: issue.first_seen, last_seen: issue.last_seen, pages: ['Unstructured Explorer › RIMDocs'] },
    ],
    user: '',
    bucket_seconds: 3600, range_start: summary.start, ai_result: null, ai_by: '', status_by: '',
    latest: [{ id: '1', occurred_at: issue.last_seen, level: 'error', message: 'KeyError', stack: 'Traceback\n  File "/app/unstructured.py", line 9, in _summarise\nKeyError', context: { method: 'GET', route: '/api/unstructured/{doc}/summary' }, user_email: 'a@x.com' }],
  };

  beforeEach(() => {
    apiJson.mockReset();
    apiJson.mockImplementation(async (url, init) => {
      if (url.startsWith('/api/system-logs/summary')) return summary;
      if (url.startsWith('/api/system-logs/issues?')) return { items: [issue], total: 1, page: 1, page_size: 25 };
      if (url.endsWith('/explain')) return { result: { summary: 'Missing key', cause: 'c', impact: 'i', fix: ['Use .get'], where: 'x', severity: 'high', confidence: 'high' }, ai_by: 'me@x.com', ai_at: issue.last_seen };
      if (url.endsWith('/status')) return { status: JSON.parse(JSON.stringify(init.body)).status };
      if (url === `/api/system-logs/issues/${issue.fingerprint}` && init?.method === 'DELETE') return { deleted: 1, fingerprints: [issue.fingerprint] };
      if (url === '/api/system-logs/delete') {
        return init.body.status ? { deleted: 3, fingerprints: [] } : { deleted: init.body.fingerprints.length, fingerprints: init.body.fingerprints };
      }
      if (url.startsWith(`/api/system-logs/issues/${issue.fingerprint}`)) {
        const user = new URLSearchParams(url.split('?')[1]).get('user') || '';
        return { ...detail, user, latest: user ? detail.latest.filter((e) => e.user_email === user) : detail.latest };
      }
      if (url.startsWith('/api/system-logs/pages')) return { items: detail.pages };
      if (url.startsWith('/api/system-logs/people')) {
        return { items: detail.people.map((p) => ({ ...p, issues: 1, error_issues: 1, events: p.n, pages: [{ page: p.pages[0], n: p.n }], page_count: 1 })), total: 2 };
      }
      if (url.startsWith('/api/system-logs/person')) {
        return { email: 'a.smith@x.com', events: 5, first_seen: issue.first_seen, last_seen: issue.last_seen,
          issues: [{ ...issue, n: 5 }], pages: [{ page: 'Unstructured Explorer › RIMDocs', n: 5, last_seen: issue.last_seen, path: '/unstructured-explorer?doctype=rimdocs' }] };
      }
      throw new Error(`unexpected ${url}`);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    rbac.manage = false;
  });

  const mount = async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/audit/system']}>
          <BreadcrumbProvider>
            <Breadcrumbs />
            <Routes><Route path="/audit/system" element={<SystemLogs />} /></Routes>
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });
    await flushAll();
  };
  const dialog = () => document.querySelector('.sl-confirm');
  const buttonIn = (el, label) => [...el.querySelectorAll('button')].find((b) => b.textContent.includes(label));

  it('deletes nothing without the permission', async () => {
    await mount();
    expect(container.querySelector('.sl-check')).toBeNull();
    expect(container.querySelector('[aria-label="Clean up"]')).toBeNull();
    await act(async () => { container.querySelector('.sl-row').click(); });
    await flushAll();
    expect(buttonIn(document.querySelector('.sl-drawer'), 'Delete')).toBeUndefined();
  });

  it('deletes picked issues, one issue, or a whole status after confirming', async () => {
    rbac.manage = true;
    await mount();
    // pick, then delete the picked ones
    await act(async () => { container.querySelector('.sl-rows .sl-check').click(); });
    expect(container.querySelector('.sl-bulk').textContent).toContain('1 selected');
    await act(async () => { buttonIn(container.querySelector('.sl-bulk'), 'Delete 1').click(); });
    expect(dialog().querySelector('h2').textContent).toBe('Delete this issue?');
    await act(async () => { buttonIn(dialog(), 'No, keep them').click(); });
    expect(dialog()).toBeNull();
    expect(apiJson).not.toHaveBeenCalledWith(expect.stringContaining('delete'), expect.anything());
    await act(async () => { buttonIn(container.querySelector('.sl-bulk'), 'Delete 1').click(); });
    await act(async () => { buttonIn(dialog(), 'Yes, delete it').click(); });
    await flushAll();
    expect(apiJson).toHaveBeenCalledWith(`/api/system-logs/issues/${issue.fingerprint}`, { method: 'DELETE' });
    expect(container.querySelector('.sl-notice').textContent).toBe('Deleted 1 issue.');
    expect(container.querySelector('.sl-bulk')).toBeNull();

    // from the issue panel; the panel closes once it's gone
    await act(async () => { container.querySelector('.sl-row').click(); });
    await flushAll();
    await act(async () => { buttonIn(document.querySelector('.sl-drawer'), 'Delete').click(); });
    // Esc closes only the confirm box, not the panel under it
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(dialog()).toBeNull();
    expect(document.querySelector('.sl-drawer')).not.toBeNull();
    await act(async () => { buttonIn(document.querySelector('.sl-drawer'), 'Delete').click(); });
    await act(async () => { buttonIn(dialog(), 'Yes, delete it').click(); });
    await flushAll();
    expect(document.querySelector('.sl-drawer')).toBeNull();

    // clean up everything: the box must be ticked first
    await act(async () => { container.querySelector('[aria-label="Clean up"]').click(); });
    const menu = container.querySelector('.sl-menu');
    expect(buttonIn(menu, 'Muted issues').disabled).toBe(true);
    await act(async () => { buttonIn(menu, 'Everything').click(); });
    expect(dialog().querySelector('h2').textContent).toBe('Delete all system logs?');
    const confirmBtn = buttonIn(dialog(), 'Yes, delete everything');
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => { dialog().querySelector('.sl-confirm-ack input').click(); });
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => { confirmBtn.click(); });
    await flushAll();
    expect(apiJson).toHaveBeenCalledWith('/api/system-logs/delete', { method: 'POST', body: { status: 'all' } });
    expect(container.querySelector('.sl-notice').textContent).toBe('Deleted 3 issues.');
  });

  it('lists issues and opens one, with AI and status actions', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/audit/system']}>
          <BreadcrumbProvider>
            <Breadcrumbs />
            <Routes><Route path="/audit/system" element={<SystemLogs />} /></Routes>
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });
    await flushAll();
    expect(container.querySelector('.sl-row-title').textContent).toBe('KeyError: doc_count');
    expect(container.querySelector('.sl-kpi-value').textContent).toBe('1');

    await act(async () => { container.querySelector('.sl-row').click(); });
    await flushAll();
    const drawer = document.querySelector('.sl-drawer');
    expect(drawer.querySelector('.sl-drawer-title').textContent).toBe('KeyError: doc_count');
    expect(drawer.querySelector('.sl-stack .ours').textContent).toContain('unstructured.py');
    expect(document.title).toBe('KeyError: doc_count · System Logs · Audit Log · SmartHub');

    const button = (label) => [...drawer.querySelectorAll('button')].find((b) => b.textContent.includes(label));
    await act(async () => { button('Explain this issue').click(); });
    await flushAll();
    expect(drawer.querySelector('.sl-ai-summary').textContent).toBe('Missing key');
    expect(drawer.querySelector('.sl-ai-out ol').textContent).toBe('Use .get');

    await act(async () => { button('Resolve').click(); });
    await flushAll();
    expect(apiJson).toHaveBeenCalledWith(`/api/system-logs/issues/${issue.fingerprint}/status`, { method: 'PUT', body: { status: 'resolved' } });
    expect(drawer.querySelector('.sl-status.resolved')).not.toBeNull();

    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(document.querySelector('.sl-drawer')).toBeNull();
  });

  it('shows the pages and people an issue hit, and who', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/audit/system']}>
          <BreadcrumbProvider>
            <Breadcrumbs />
            <Routes><Route path="/audit/system" element={<SystemLogs />} /></Routes>
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });
    await flushAll();
    expect(container.querySelector('.sl-pagechips').textContent).toBe('Unstructured Explorer › RIMDocs+1');
    // the page dropdown lists every page the issues were on
    await act(async () => { container.querySelector('button.sl-where').click(); });
    expect([...document.querySelectorAll('.sl-pop [role=option] .sl-pop-t')].map((o) => o.textContent))
      .toEqual(['All pages', 'Unstructured Explorer › RIMDocs', 'Outside the portal']);
    await act(async () => {
      document.querySelector('.sl-pop').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('.sl-pop')).toBeNull();

    await act(async () => { container.querySelector('.sl-row').click(); });
    await flushAll();
    const drawer = () => document.querySelector('.sl-drawer');
    const pageRows = [...drawer().querySelectorAll('.sl-pagerows li')];
    expect(pageRows[0].querySelector('a').getAttribute('href')).toBe('/unstructured-explorer?doctype=rimdocs');
    expect(pageRows[1].querySelector('.sl-pagename.none').textContent).toBe('Outside the portal');
    expect([...drawer().querySelectorAll('.sl-person-main b')].map((b) => b.textContent)).toEqual(['A Smith', 'R Mehta']);

    // Someone's own occurrences
    await act(async () => { drawer().querySelectorAll('.sl-person')[1].click(); });
    await flushAll();
    expect(apiJson).toHaveBeenCalledWith(`/api/system-logs/issues/${issue.fingerprint}?range=24h&user=r.mehta%40x.com`, expect.anything());
    expect(drawer().querySelector('.sl-filterchip').textContent).toContain('R Mehta');
    expect(drawer().querySelector('.sl-muted').textContent).toContain("No full copy was kept of R Mehta's occurrences");

    // Everyone, then one person, then back into an issue for them
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await act(async () => { container.querySelector('.sl-kpi.link').click(); });
    await flushAll();
    expect(drawer().querySelector('.sl-drawer-title').textContent).toBe('Who errors hit');
    expect(document.title).toBe('People affected · System Logs · Audit Log · SmartHub');
    await act(async () => { drawer().querySelector('.sl-person').click(); });
    await flushAll();
    expect(drawer().querySelector('.sl-drawer-title').textContent).toBe('A Smith');
    expect(document.title).toBe('A Smith · People affected · Audit Log · SmartHub');   // titles keep three levels
    await act(async () => { drawer().querySelector('.sl-rows.compact .sl-row').click(); });
    await flushAll();
    expect(drawer().querySelector('.sl-drawer-title').textContent).toBe('KeyError: doc_count');
    expect(drawer().querySelector('.sl-filterchip').textContent).toContain('A Smith');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await flushAll();
    expect(drawer().querySelector('.sl-drawer-title').textContent).toBe('A Smith');
  });
});

describe('apiFetch for background work', () => {
  it('never starts a sign-in redirect when interactive is false', async () => {
    const real = await vi.importActual('../src/utils/apiClient');
    msal.acquireTokenSilent = vi.fn().mockRejectedValue(Object.assign(new Error('x'), { errorCode: 'interaction_required' }));
    msal.acquireTokenRedirect = vi.fn().mockResolvedValue(undefined);
    await expect(real.apiFetch('/api/system-logs/client', { method: 'POST', interactive: false })).rejects.toMatchObject({ status: 401 });
    expect(msal.acquireTokenRedirect).not.toHaveBeenCalled();
    await expect(real.apiFetch('/api/anything')).rejects.toMatchObject({ status: 401 });
    expect(msal.acquireTokenRedirect).toHaveBeenCalledTimes(1);
  });

  it('tells the backend which page a call came from', async () => {
    const real = await vi.importActual('../src/utils/apiClient');
    msal.acquireTokenSilent = vi.fn().mockResolvedValue({ accessToken: 't' });
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/audit/system?range=7d');
    await real.apiFetch('/api/x');
    const headers = fetchMock.mock.calls[0][1].headers;
    expect(decodeURIComponent(headers.get('X-SmartHub-Page'))).toBe('Audit Log › System Logs');
    expect(decodeURIComponent(headers.get('X-SmartHub-Path'))).toBe('/audit/system?range=7d');
    expect(headers.get('X-Client-App')).toBe('SmartHub');
    expect(real.appHeaders()['X-SmartHub-Page']).toBe(encodeURIComponent('Audit Log › System Logs'));
    vi.unstubAllGlobals();
    window.history.pushState({}, '', '/');
  });
});
