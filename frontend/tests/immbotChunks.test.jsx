// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const apiFetch = vi.fn();
vi.mock('../src/utils/apiClient', () => ({ apiFetch: (...a) => apiFetch(...a), apiJson: vi.fn(), downloadFile: vi.fn() }));
vi.mock('../src/context/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }));

const { ImmbotChunks, ChunkSearch } = await import('../src/pages/components/ImmbotExplorer');

const ok = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
const fail = (status, detail) => Promise.resolve({ ok: false, status, json: () => Promise.resolve({ detail }) });

const chunk = (i, extra = {}) => ({
  CHUNK_ID: `c${i}`, DOC_ID: 'd1', CHUNK_INDEX: i, CHUNK_TOTAL: 300, CHUNK_LEVEL: 'section',
  SECTION_TITLE: `Section ${i}`, PAGE_START: i + 1, PAGE_END: i + 1, CONTENT_TYPES: ['text'],
  CHUNK_TEXT: `body ${i}`, ...extra,
});
const payload = (chunks, extra = {}) => ({
  file_name: '0901bacc804ebebf.pdf', chunks, count: chunks.length, ingestions: 1, truncated: false, ...extra,
});

let root, el;
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const mount = async (docId = '0901bacc804ebebf', query = '') => {
  await act(async () => { root.render(<ImmbotChunks api="/api/immbot" docId={docId} query={query} />); });
  await flush();
};
const cards = () => el.querySelectorAll('li');
const typeInto = async (input, value) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
};
const buttonByText = (re) => [...el.querySelectorAll('button')].find(b => re.test(b.textContent));

beforeEach(() => {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  apiFetch.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

describe('IMMBOT chunks panel', () => {
  it('asks for one document by its object id', async () => {
    apiFetch.mockReturnValue(ok(payload([chunk(0)])));
    await mount('0901bacc804ebebf');
    expect(apiFetch.mock.calls[0][0]).toBe('/api/immbot/chunks?doc_id=0901bacc804ebebf');
    expect(apiFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('reads as one column: section once, page and chunk number in the margin', async () => {
    apiFetch.mockReturnValue(ok(payload([chunk(0), chunk(1, { SECTION_TITLE: 'Section 0', PAGE_END: 4 }), chunk(2)])));
    await mount();
    expect(cards()).toHaveLength(3);
    const headings = [...el.querySelectorAll('h4')].map(h => h.textContent);
    expect(headings).toEqual(['Section 0', 'Section 2']);  // chunk 1 continues section 0
    expect(cards()[0].textContent).toContain('#1');
    expect(cards()[1].textContent).toContain('pp. 2–4');
    expect(el.textContent).toContain('3 chunks across 4 pages');
  });

  it('says when a document has not been chunked', async () => {
    apiFetch.mockReturnValue(ok(payload([])));
    await mount();
    expect(el.textContent).toContain("This document hasn't been chunked yet");
    expect(el.textContent).toContain('0901bacc804ebebf.pdf');
  });

  it('filters by the search and highlights the hits', async () => {
    apiFetch.mockReturnValue(ok(payload([chunk(0), chunk(1, { CHUNK_TEXT: 'Golimumab stability' })])));
    await mount();
    await mount(undefined, 'golimumab');
    expect(apiFetch).toHaveBeenCalledTimes(1);  // searching doesn't refetch
    expect(cards()).toHaveLength(1);
    expect(el.textContent).toContain('1 of 2 chunks match');
    expect([...el.querySelectorAll('mark')].map(m => m.textContent)).toEqual(['Golimumab']);
    await mount(undefined, 'nothing like this');
    expect(el.textContent).toContain('No chunks match "nothing like this"');
  });

  it('turns pipe rows into a real table and drops the markers', async () => {
    const text = 'Intro line\n[TABLE]\n| Test | Result |\n|---|---|\n| pH | 5.5 |\n[/TABLE]\nAfter';
    apiFetch.mockReturnValue(ok(payload([chunk(0, { CHUNK_TEXT: text })])));
    await mount();
    const rows = [...el.querySelectorAll('table tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent));
    expect(rows).toEqual([['Test', 'Result'], ['pH', '5.5']]);
    expect(el.textContent).not.toContain('[TABLE]');
    expect(el.textContent).toContain('Intro line');
    expect(el.textContent).toContain('After');
  });

  it('shows chunks a page at a time', async () => {
    apiFetch.mockReturnValue(ok(payload(Array.from({ length: 250 }, (_, i) => chunk(i)))));
    await mount();
    expect(cards()).toHaveLength(100);
    await act(async () => { buttonByText(/Show 100 more/).click(); });
    expect(cards()).toHaveLength(200);
    await act(async () => { buttonByText(/Show 50 more/).click(); });
    expect(cards()).toHaveLength(250);
    expect(buttonByText(/more/)).toBeUndefined();
  });

  it('folds long chunks and opens them on request', async () => {
    apiFetch.mockReturnValue(ok(payload([chunk(0, { CHUNK_TEXT: 'x'.repeat(1000) })])));
    await mount();
    const btn = buttonByText(/Show full chunk/);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(cards()[0].querySelector('.max-h-\\[168px\\]')).not.toBeNull();
    await act(async () => { btn.click(); });
    expect(cards()[0].querySelector('.max-h-\\[168px\\]')).toBeNull();
    expect(buttonByText(/Show less/)).toBeDefined();
  });

  it('shows only the fullest copy when the file was ingested twice', async () => {
    const twice = [chunk(0), chunk(1), chunk(0, { CHUNK_ID: 'x0', DOC_ID: 'd2' })];
    apiFetch.mockReturnValue(ok(payload(twice, { truncated: true, ingestions: 2 })));
    await mount();
    expect(el.textContent).toContain('Showing the first 3 chunks');
    expect(el.textContent).not.toContain('Ingested');
    expect(buttonByText(/Copy/)).toBeUndefined();
    expect(cards()).toHaveLength(2);
    expect(el.querySelector('#chunk-x0')).toBeNull();
  });

  it('the map starts collapsed and opens on request', async () => {
    apiFetch.mockReturnValue(ok(payload([chunk(0), chunk(1)])));
    await mount();
    const toggle = buttonByText(/Show map/);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('2 chunks across 2 pages');
    expect(el.querySelector('svg[role="img"]')).toBeNull();
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('svg[role="img"]')).not.toBeNull();
    await act(async () => { buttonByText(/Hide map/).click(); });
    expect(el.querySelector('svg[role="img"]')).toBeNull();
  });

  it('the map marks every chunk and jumps past the loaded page', async () => {
    apiFetch.mockReturnValue(ok(payload(Array.from({ length: 150 }, (_, i) => chunk(i)))));
    await mount();
    await act(async () => { buttonByText(/Show map/).click(); });
    const svg = el.querySelector('svg[role="img"]');
    expect(svg.getAttribute('aria-label')).toContain('150 chunks');
    expect(svg.querySelectorAll('rect').length).toBe(150);
    svg.getBoundingClientRect = () => ({ left: 0, width: 150, top: 0, height: 28 });
    await act(async () => { svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 140.5 })); });
    await flush();
    expect(cards()).toHaveLength(150);
    expect(el.querySelector('#chunk-c140')).not.toBeNull();
  });

  it('shows the error and retries', async () => {
    apiFetch.mockReturnValueOnce(fail(504, 'Loading chunks took too long. Please try again.'));
    await mount();
    expect(el.textContent).toContain('Loading chunks took too long');
    apiFetch.mockReturnValueOnce(ok(payload([chunk(0)])));
    await act(async () => { buttonByText(/retry|try again/i).click(); });
    await flush();
    expect(cards()).toHaveLength(1);
  });
});

describe('chunk search box', () => {
  function Harness({ onDocKey }) {
    const [q, setQ] = React.useState('');
    React.useEffect(() => {
      document.addEventListener('keydown', onDocKey);
      return () => document.removeEventListener('keydown', onDocKey);
    }, [onDocKey]);
    return <div><ChunkSearch value={q} onChange={setQ} /><span data-testid="q">{q}</span></div>;
  }
  const input = () => el.querySelector('input[type="search"]');
  const iconButton = () => el.querySelector('button[aria-label="Search in chunks"]');

  it('starts as an icon and opens into a focused box', async () => {
    await act(async () => { root.render(<Harness onDocKey={() => {}} />); });
    expect(input()).toBeNull();
    await act(async () => { iconButton().click(); });
    expect(input()).not.toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it('stays open while it has text and closes when emptied and left', async () => {
    await act(async () => { root.render(<Harness onDocKey={() => {}} />); });
    await act(async () => { iconButton().click(); });
    await typeInto(input(), 'cmc');
    await act(async () => { input().focus(); input().blur(); });
    expect(input().value).toBe('cmc');
    await typeInto(input(), '');
    await act(async () => { input().focus(); input().blur(); });
    expect(input()).toBeNull();
    expect(iconButton()).not.toBeNull();
  });

  it('Escape clears the search without closing the panel', async () => {
    const onDocKey = vi.fn();
    await act(async () => { root.render(<Harness onDocKey={onDocKey} />); });
    await act(async () => { iconButton().click(); });
    await typeInto(input(), 'cmc');
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(el.querySelector('[data-testid="q"]').textContent).toBe('');
    expect(input()).toBeNull();
    expect(onDocKey).not.toHaveBeenCalled();
  });
});
