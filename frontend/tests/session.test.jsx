// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The session's auth state, driven per test.
const auth = {
  user: { name: 'Rivera, Ana', email: 'ana.rivera@its.jnj.com' },
  authenticated: true,
  loading: false,
  expired: false,
  logout: vi.fn(),
  expireSession: vi.fn(),
  signBackIn: vi.fn(),
};
vi.mock('../src/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../src/utils/auditLog', () => ({ logAuditEvent: vi.fn(async () => {}) }));
vi.mock('../src/utils/perfTier', () => ({ usePerfTier: () => 'lite' }));

const { SessionTimeoutProvider } = await import('../src/context/SessionTimeoutContext');
const { default: ProtectedRoute } = await import('../src/components/ProtectedRoute');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
beforeEach(() => {
  Object.assign(auth, { authenticated: true, expired: false });
  auth.logout.mockClear(); auth.expireSession.mockClear(); auth.signBackIn.mockClear();
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const render = (ui) => act(() => root.render(<MemoryRouter>{ui}</MemoryRouter>));
const page = <ProtectedRoute><p data-page>quarterly numbers</p></ProtectedRoute>;
const idleFor = (minutes) => act(() => {
  localStorage.setItem('dqe_last_activity', String(Date.now() - minutes * 60 * 1000));
  window.dispatchEvent(new StorageEvent('storage', { key: 'dqe_last_activity', newValue: '1' }));
});

describe('session timeout', () => {
  it('ends the session in place on timeout instead of signing out', async () => {
    vi.useFakeTimers();
    render(<SessionTimeoutProvider>{page}</SessionTimeoutProvider>);
    idleFor(16);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(auth.expireSession).toHaveBeenCalledTimes(1);
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('shows the expired card over the layout, which stays mounted, and signs back in from it', () => {
    Object.assign(auth, { authenticated: false, expired: true });
    document.title = 'EvidenceFlow · SmartHub';
    render(<SessionTimeoutProvider>{page}</SessionTimeoutProvider>);
    const card = document.querySelector('[data-session-expired]');
    expect(card.querySelector('#sx-title').textContent).toBe('Your session has expired');
    expect(document.activeElement.textContent).toBe('Sign back in');
    expect(document.title).toBe('Session expired · EvidenceFlow · SmartHub');
    // the route guard keeps the layout (the app removes the page's content itself)
    expect(host.querySelector('[data-page]')).not.toBeNull();
    act(() => card.querySelector('button').click());
    expect(auth.signBackIn).toHaveBeenCalledTimes(1);
    expect(card.querySelector('button').disabled).toBe(true);
  });

  it('expires in place when another tab timed out', () => {
    render(<SessionTimeoutProvider>{page}</SessionTimeoutProvider>);
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'dqe_logout_broadcast', newValue: `timeout:${Date.now()}` })));
    expect(auth.expireSession).toHaveBeenCalledWith({ broadcast: false });
  });

  it('keeps "Sign out now" a real sign-out', async () => {
    vi.useFakeTimers();
    render(<SessionTimeoutProvider>{page}</SessionTimeoutProvider>);
    idleFor(13.5);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const signOut = [...document.querySelectorAll('[data-session-timeout-modal] button')].find((b) => b.textContent === 'Sign out now');
    await act(async () => { signOut.click(); });
    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(auth.expireSession).not.toHaveBeenCalled();
  });
});
