// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = { user: null, logout: vi.fn() };
vi.mock('../src/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../src/context/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: () => false, roleDefinition: { name: 'Viewer' } }),
}));
vi.mock('../src/context/AssistantSettingsContext', () => ({
  useAssistantSettings: () => ({ enabled: false, setEnabled: () => {} }),
}));
vi.mock('../src/hooks/useProfilePhoto', () => ({
  useProfilePhoto: () => ({ profilePhoto: null, photoLoading: false }),
}));
vi.mock('../src/utils/motion', () => ({ useReducedMotion: () => false, saveReducedMotion: () => {} }));

const { default: Header } = await import('../src/components/Header');
const { BreadcrumbProvider } = await import('../src/components/Breadcrumbs');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let host;
let root;
beforeEach(() => {
  window.matchMedia = (query) => ({ matches: !/max-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const openMenu = (user) => {
  auth.user = user;
  act(() => root.render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <BreadcrumbProvider><Header /></BreadcrumbProvider>
    </MemoryRouter>,
  ));
  act(() => host.querySelector('[aria-haspopup="menu"][aria-label^="Account"]').click());
  return host.querySelector('[role="menu"][aria-label="Account"]');
};

const pressOutside = () => act(() => {
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
});

describe('Header', () => {
  it('shows the app name as GRA - SmartHub', () => {
    openMenu({ name: 'Rivera, Ana', email: 'ana.rivera@its.jnj.com' });
    expect(host.querySelector('header').textContent).toContain('GRA - SmartHub');
  });

  it('shows the email and its copy button when the account has one', () => {
    const menu = openMenu({ name: 'Rivera, Ana', email: 'ana.rivera@its.jnj.com' });
    expect(menu.textContent).toContain('ana.rivera@its.jnj.com');
    expect(menu.querySelector('[aria-label="Copy email address"]')).not.toBeNull();
  });

  it('never makes up an email when the account has none', () => {
    const menu = openMenu({ name: 'Rivera, Ana', username: 'arivera' });
    expect(menu.textContent).not.toContain('@');
    expect(menu.querySelector('[aria-label="Copy email address"]')).toBeNull();
  });

  it('closes the account menu on a press outside it', () => {
    openMenu({ name: 'Rivera, Ana', email: 'ana.rivera@its.jnj.com' });
    pressOutside();
    expect(host.querySelector('[role="menu"][aria-label="Account"]')).toBeNull();
  });
});
