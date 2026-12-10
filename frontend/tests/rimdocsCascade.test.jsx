// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// a stand-in backend: values depend on the filters sent
const apiFetch = vi.fn();
vi.mock('../src/utils/apiClient', () => ({ apiFetch: (...a) => apiFetch(...a), apiJson: vi.fn(), downloadFile: vi.fn() }));
vi.mock('../src/context/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }));
vi.mock('../src/context/AuthContext', () => ({ useAuth: () => ({}) }));

const { FacetGroup } = await import('../src/pages/Unstructured');

const answer = (values) => ({ ok: true, json: async () => ({ values }) });
let root, el, selected;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const render = async (scopeQuery) => {
  await act(async () => {
    root.render(<FacetGroup label="Domain" column="DOMAIN" selected={selected} onChange={(v) => { selected = v; }} scopeQuery={scopeQuery} />);
  });
  await flush();
};
const labels = () => [...el.querySelectorAll('label')].map(l => l.textContent.trim() + (l.className.includes('opacity-50') ? ' (out)' : ''));
const open = async () => { await act(async () => { el.querySelector('button').click(); }); await flush(); };
const urls = () => apiFetch.mock.calls.map(c => decodeURIComponent(c[0]));

beforeEach(() => {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  selected = [];
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url) => (decodeURIComponent(url).includes('"P1"') ? answer(['CMC', 'Clinical']) : answer(['CMC', 'Clinical', 'Nonclinical'])));
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('RimDocs filter lists cascade', () => {
  it('loads nothing until opened', async () => {
    await render('');
    expect(apiFetch).not.toHaveBeenCalled();
    await open();
    expect(labels()).toEqual(['CMC', 'Clinical', 'Nonclinical']);
  });

  it('sends the page filters and refreshes an open list when they change', async () => {
    await render('');
    await open();
    await render(new URLSearchParams({ filters: JSON.stringify({ PRODUCT_CODE: ['P1'] }) }).toString());
    expect(urls().at(-1)).toContain('column=DOMAIN&filters={"PRODUCT_CODE":["P1"]}');
    expect(labels()).toEqual(['CMC', 'Clinical']);
  });

  it('keeps a ticked value the other filters rule out, so it can be unticked', async () => {
    selected = ['Nonclinical'];
    await render('');
    await open();
    await render(new URLSearchParams({ filters: JSON.stringify({ PRODUCT_CODE: ['P1'], DOMAIN: ['Nonclinical'] }) }).toString());
    expect(labels()).toEqual(['CMC', 'Clinical', 'Nonclinical (out)']);
  });

  it('does not refetch when nothing changed, and retries after a failure', async () => {
    await render('');
    await open();
    await render('');
    expect(apiFetch).toHaveBeenCalledTimes(1);
    apiFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await render('search_file_name=x');
    expect(el.textContent).toContain("Couldn't load values.");
    await act(async () => { [...el.querySelectorAll('button')].find(b => b.textContent === 'Retry').click(); });
    await flush();
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(labels()).toEqual(['CMC', 'Clinical', 'Nonclinical']);
  });
});
