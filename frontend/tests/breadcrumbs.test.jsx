// @vitest-environment jsdom
import React, { act, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Breadcrumbs, { BreadcrumbProvider, BreadcrumbSlot, useBreadcrumbExtra } from '../src/components/Breadcrumbs';
import { breadcrumbFor, describeLocation, pageTitle, titleForTrail } from '../src/config/tools';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const labels = (steps) => steps.map((s) => s.label);

describe('breadcrumbFor', () => {
  it('gives the dashboard a single current step', () => {
    expect(breadcrumbFor('/dashboard', '')).toEqual([{ label: 'Dashboard', home: true }]);
    expect(breadcrumbFor('/', '')).toEqual([{ label: 'Dashboard', home: true }]);
  });

  it('walks a tool trail in table order, each step linking to its own level', () => {
    const steps = breadcrumbFor('/dqe', '?tab=failed-rows&check=Business_defined_checks&unrelated=1');
    expect(labels(steps)).toEqual(['GRA-SmartHub', 'Data Quality Engine', 'Business Defined Checks', 'Failed Rows']);
    expect(steps[0]).toMatchObject({ to: '/dashboard', home: true });
    expect(steps[1].to).toBe('/dqe');
    expect(steps[2].to).toBe('/dqe?check=Business_defined_checks');
    expect(steps[3].to).toBeUndefined();
    expect(steps[3].self).toBe('/dqe?check=Business_defined_checks&tab=failed-rows');
  });

  it('skips values it has no label for, and shows user data verbatim', () => {
    expect(labels(breadcrumbFor('/dqe', '?check=nope&tab=trends'))).toEqual(['GRA-SmartHub', 'Data Quality Engine']);
    const api = breadcrumbFor('/data-api', '?api=clinical-sites&tab=tables');
    expect(labels(api)).toEqual(['GRA-SmartHub', 'Data API Export', 'clinical-sites', 'Tables']);
    expect(api[2].to).toBe('/data-api?api=clinical-sites');
  });

  it('counts a level only while the view it belongs to is open', () => {
    // Unstructured keeps Virtual Regulator's scope in the URL after switching set
    expect(labels(breadcrumbFor('/unstructured-explorer', '?doctype=immbot&vrscope=external')))
      .toEqual(['GRA-SmartHub', 'Unstructured Explorer', 'IMMBOT']);
    expect(labels(breadcrumbFor('/unstructured-explorer', '?doctype=vr&vrscope=external')))
      .toEqual(['GRA-SmartHub', 'Unstructured Explorer', 'Virtual Regulator', 'External']);
    // IT Checks uses ?tab for an opened table's tabs, not a page level
    expect(labels(breadcrumbFor('/dqe', '?check=IT_Checks&tab=overview'))).toEqual(['GRA-SmartHub', 'Data Quality Engine', 'IT Checks']);
    expect(labels(breadcrumbFor('/dqe', '?check=Data_Validation&indctatab=issues'))).toEqual(['GRA-SmartHub', 'Data Quality Engine', 'Data Validation']);
    // a Data API tab needs an API, a Pipeline Studio view needs a pipeline
    expect(labels(breadcrumbFor('/data-api', '?tab=tables'))).toEqual(['GRA-SmartHub', 'Data API Export']);
    expect(labels(breadcrumbFor('/pipeline-studio', '?ssview=validate'))).toEqual(['GRA-SmartHub', 'Pipeline Studio']);
  });

  it('uses the short crumb label when a tool has one', () => {
    expect(labels(breadcrumbFor('/rag', '?tab=epod'))).toEqual(['GRA-SmartHub', 'RAG', 'EPOD RAG']);
  });

  it('covers child routes and pages outside the catalogue', () => {
    expect(labels(breadcrumbFor('/rag/evaluation', ''))).toEqual(['GRA-SmartHub', 'RAG', 'RAG Evaluation']);
    expect(labels(breadcrumbFor('/audit-edit-force', ''))).toEqual(['GRA-SmartHub', 'Audit Log', 'Edit mode']);
    expect(labels(breadcrumbFor('/about', ''))).toEqual(['GRA-SmartHub', 'About us']);
    expect(labels(breadcrumbFor('/nowhere', ''))).toEqual(['GRA-SmartHub', 'Page not found']);
  });

  it('builds the standalone Data API table view trail', () => {
    const steps = breadcrumbFor('/data-api-view/clinical%20sites/sites', '');
    expect(labels(steps)).toEqual(['GRA-SmartHub', 'Data API Export', 'clinical sites', 'sites']);
    expect(steps[2].to).toBe('/data-api?api=clinical%20sites');
  });

  it('never ends on a link', () => {
    ['/dashboard', '/dqe', '/data-studio?pane=s3', '/about', '/rag/evaluation'].forEach((url) => {
      const [path, search = ''] = url.split('?');
      const steps = breadcrumbFor(path, search && `?${search}`);
      expect(steps[steps.length - 1].to).toBeUndefined();
    });
  });
});

describe('tab titles', () => {
  const title = (url) => {
    const [path, search = ''] = url.split('?');
    return titleForTrail(breadcrumbFor(path, search && `?${search}`));
  };

  it('reads page, parent, tool, then SmartHub', () => {
    expect(title('/dqe?check=Business_defined_checks&tab=failed-rows')).toBe('Failed Rows · Business Defined Checks · Data Quality Engine · SmartHub');
    expect(title('/data-studio?pane=s3')).toBe('S3 Explorer · Data Studio · SmartHub');
    expect(title('/audit')).toBe('Audit Log · SmartHub');
    expect(title('/about')).toBe('About us · SmartHub');
    expect(title('/dashboard')).toBe('Dashboard · SmartHub');
    expect(title('/nowhere')).toBe('Page not found · SmartHub');
  });

  it('keeps only the page, its parent and its tool on deep trails', () => {
    const steps = breadcrumbFor('/unstructured-explorer', '?doctype=vr&vrscope=external')
      .concat([{ label: 'Health authorities' }, { label: 'FDA' }, { label: 'Approval Letters' }]);
    expect(titleForTrail(steps)).toBe('Approval Letters · FDA · Unstructured Explorer · SmartHub');
  });

  it('builds titles for pages outside the trail', () => {
    expect(pageTitle('Signed out')).toBe('Signed out · SmartHub');
  });
});

describe('describeLocation', () => {
  it('still reports the trail labels for recent visits', () => {
    expect(describeLocation('/data-studio', '?pane=s3')).toEqual({
      toolId: 'data-studio',
      path: '/data-studio?pane=s3',
      trail: ['S3 Explorer'],
    });
    expect(describeLocation('/dashboard', '')).toBeNull();
  });
});

// ---------------------------------------------------------------- component
let host;
let root;
let narrow = false;
beforeEach(() => {
  narrow = false;
  window.matchMedia = (query) => ({
    get matches() { return /max-width/.test(query) ? narrow : !narrow; },
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (ui) => act(() => root.render(ui));
const trail = () => [...host.querySelectorAll('nav.bc li')].map((li) => li.textContent);
const links = () => [...host.querySelectorAll('nav.bc ol a')].map((a) => a.getAttribute('href'));
const current = () => host.querySelector('nav.bc [aria-current="page"]')?.textContent;

const Extra = ({ steps, after }) => {
  const memo = useMemo(() => steps, [steps]);
  useBreadcrumbExtra(memo, { after });
  return null;
};

const app = (url, page = null) => (
  <MemoryRouter initialEntries={[url]}>
    <BreadcrumbProvider>
      <Breadcrumbs />
      <Routes><Route path="*" element={page} /></Routes>
    </BreadcrumbProvider>
  </MemoryRouter>
);

describe('Breadcrumbs', () => {
  it('renders the URL trail with one link per level and the page as current', () => {
    render(app('/dqe?check=Business_defined_checks&tab=trends'));
    expect(trail()).toEqual(['GRA-SmartHub', 'Data Quality Engine', 'Business Defined Checks', 'Trends']);
    expect(links()).toEqual(['/dashboard', '/dqe', '/dqe?check=Business_defined_checks']);
    expect(current()).toBe('Trends');
    expect(document.title).toBe('Trends · Business Defined Checks · Data Quality Engine · SmartHub');
  });

  it('appends page levels and turns the URL level above them into a link', () => {
    const steps = [{ label: 'Health authorities', to: '/x?ha=*' }, { label: 'FDA' }];
    render(app('/unstructured-explorer?doctype=vr&vrscope=external', <Extra steps={steps} />));
    expect(trail()).toEqual(['GRA-SmartHub', 'Unstructured Explorer', 'Virtual Regulator', 'External', 'Health authorities', 'FDA']);
    expect(links()).toContain('/unstructured-explorer?doctype=vr&vrscope=external');
    expect(current()).toBe('FDA');
  });

  it('replaces the URL levels after the one a page names', () => {
    render(app('/dqe?check=Business_defined_checks&tab=failed-rows', <Extra steps={[{ label: 'Executive View' }]} after="check" />));
    expect(trail()).toEqual(['GRA-SmartHub', 'Data Quality Engine', 'Business Defined Checks', 'Executive View']);
    expect(links()).toEqual(['/dashboard', '/dqe', '/dqe?check=Business_defined_checks']);
    expect(document.title).toBe('Executive View · Business Defined Checks · Data Quality Engine · SmartHub');
  });

  it('drops a page\'s levels as soon as it is left', () => {
    let go;
    const Nav = () => { go = useNavigate(); return null; };
    render(
      <MemoryRouter initialEntries={['/pipeline-studio?pipeline=p1']}>
        <BreadcrumbProvider>
          <Breadcrumbs />
          <Nav />
          <Routes>
            <Route path="/pipeline-studio" element={<Extra steps={[{ label: 'Nightly load' }]} after="tool" />} />
            <Route path="*" element={null} />
          </Routes>
        </BreadcrumbProvider>
      </MemoryRouter>,
    );
    expect(trail()).toEqual(['GRA-SmartHub', 'Pipeline Studio', 'Nightly load']);
    act(() => go('/data-studio?pane=s3'));
    expect(trail()).toEqual(['GRA-SmartHub', 'Data Studio', 'S3 Explorer']);
  });

  it('puts a page\'s header pieces into the bar and drops them when the page is left', () => {
    let go;
    const Nav = () => { go = useNavigate(); return null; };
    const Page = () => {
      const [n, setN] = React.useState(0);
      return (
        <>
          <BreadcrumbSlot at="lead"><span>Up to date</span></BreadcrumbSlot>
          <BreadcrumbSlot><button type="button" onClick={() => setN(n + 1)}>Clicked {n}</button></BreadcrumbSlot>
        </>
      );
    };
    render(
      <MemoryRouter initialEntries={['/dqe']}>
        <BreadcrumbProvider>
          <Breadcrumbs />
          <Nav />
          <Routes>
            <Route path="/dqe" element={<Page />} />
            <Route path="*" element={null} />
          </Routes>
        </BreadcrumbProvider>
      </MemoryRouter>,
    );
    expect(host.querySelector('nav.bc .bc-lead')?.textContent).toBe('Up to date');
    const btn = host.querySelector('nav.bc .bc-end button');
    act(() => btn.click());
    expect(btn.textContent).toBe('Clicked 1');
    act(() => go('/about'));
    expect(host.querySelector('nav.bc .bc-lead').textContent).toBe('');
    expect(host.querySelector('nav.bc .bc-end').textContent).toBe('');
  });

  it('folds the middle levels on a phone and offers a back link to the parent', () => {
    narrow = true;
    render(app('/dqe?check=Business_defined_checks&tab=trends'));
    expect(trail()).toEqual(['GRA-SmartHub', '…', 'Business Defined Checks', 'Trends']);
    expect(host.querySelector('.bc-back').getAttribute('href')).toBe('/dqe?check=Business_defined_checks');
    act(() => host.querySelector('.bc-more').click());
    const menu = [...document.querySelectorAll('.bc-menu a')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(menu).toEqual([['Data Quality Engine', '/dqe']]);
  });

  it('closes the "…" menu on a press outside it', () => {
    narrow = true;
    render(app('/dqe?check=Business_defined_checks&tab=trends'));
    act(() => host.querySelector('.bc-more').click());
    expect(document.querySelector('.bc-menu')).not.toBeNull();
    act(() => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    expect(document.querySelector('.bc-menu')).toBeNull();
  });

  it('moves through the "…" menu with Home and End', () => {
    narrow = true;
    render(app('/dqe?check=Business_defined_checks&tab=failed-rows'));
    act(() => host.querySelector('.bc-more').click());
    const items = [...document.querySelectorAll('.bc-menu a')];
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    expect(document.activeElement).toBe(items[items.length - 1]);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); });
    expect(document.activeElement).toBe(items[0]);
  });

  it('hides its tooltip when the window is resized', () => {
    vi.useFakeTimers();
    try {
      render(app('/dqe?check=Business_defined_checks&tab=trends'));
      const home = host.querySelector('.bc-home');
      act(() => { home.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(400); });
      expect(document.querySelector('.bc-tip')?.textContent).toBe('GRA-SmartHub dashboard');
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(document.querySelector('.bc-tip')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the dashboard as a single current step with no back link', () => {
    render(app('/dashboard'));
    expect(trail()).toEqual(['Dashboard']);
    expect(host.querySelector('.bc-back')).toBeNull();
  });
});
