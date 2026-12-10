// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const apiJson = vi.fn();
vi.mock('../src/utils/apiClient', () => ({ apiFetch: vi.fn(), apiJson: (...a) => apiJson(...a), downloadFile: vi.fn() }));
vi.mock('../src/context/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }));
vi.mock('../src/context/AuthContext', () => ({ useAuth: () => ({}) }));

const { ImmbotLiveButton } = await import('../src/pages/Unstructured');

const copy = { enabled: true, live: false, built_at: 1765238000, rows: 10, building: false, building_since: null, error: null };
let root, el, onPulled;

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const button = () => el.querySelector('button');
const mount = async () => {
  await act(async () => { root.render(<ImmbotLiveButton logInPage={() => {}} onPulled={onPulled} />); });
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers();
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  onPulled = vi.fn();
  apiJson.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.useRealTimers();
});

describe('Pull live data', () => {
  it('stays hidden when the copy is turned off', async () => {
    apiJson.mockResolvedValue({ ...copy, enabled: false });
    await mount();
    expect(button()).toBeNull();
  });

  it('says when the copy was taken in the tooltip', async () => {
    apiJson.mockResolvedValue(copy);
    await mount();
    expect(button().textContent).toBe('Pull live data');
    expect(button().title).toMatch(/copy of the source table taken .* ET/);
  });

  it('pulls, waits for the new copy, then reloads the page', async () => {
    apiJson.mockResolvedValueOnce(copy);
    await mount();
    apiJson.mockResolvedValueOnce({ ...copy, building: true, building_since: 1765239000, result: 'started' });
    await act(async () => { button().click(); });
    await flush();
    expect(apiJson).toHaveBeenLastCalledWith('/api/immbot/snapshot/refresh', { method: 'POST' });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Pulling live data…');
    expect(onPulled).not.toHaveBeenCalled();

    apiJson.mockResolvedValueOnce({ ...copy, built_at: 1765239100 });
    await act(async () => { vi.advanceTimersByTime(3000); });
    await flush();
    expect(onPulled).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('Live data loaded');
    expect(button().disabled).toBe(false);
  });

  it('tells you when nothing changed', async () => {
    apiJson.mockResolvedValueOnce(copy);
    await mount();
    apiJson.mockResolvedValueOnce({ ...copy, result: 'current' });
    await act(async () => { button().click(); });
    await flush();
    expect(el.textContent).toContain('Already up to date');
    expect(onPulled).not.toHaveBeenCalled();
  });

  it('shows a failed pull', async () => {
    apiJson.mockResolvedValueOnce({ ...copy, building: true, building_since: 1765239000 });
    await mount();
    apiJson.mockResolvedValueOnce({ ...copy, error: 'Could not connect' });
    await act(async () => { vi.advanceTimersByTime(3000); });
    await flush();
    expect(el.textContent).toContain("Couldn't pull live data");
    expect(button().title).toContain('Last attempt failed: Could not connect');
  });
});
