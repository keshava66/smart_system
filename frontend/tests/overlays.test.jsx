// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Drawer } from '../src/pages/dataApi/ui';
import { Confirm } from '../src/pages/dataStudio/indexer';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; });

const esc = () => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

it('an Index Health dialog opened from a Data API drawer sits on top and owns Escape', () => {
  const closeDrawer = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const render = (dialog) => act(() => root.render(
    <Drawer onClose={closeDrawer} label="Edit alias">
      {dialog && <Confirm title="Cancel the build?" text="" yes="Cancel build" no="Keep building" onYes={() => {}} onClose={() => {}} />}
    </Drawer>,
  ));

  render(true);
  const layer = document.querySelector('.ih-layer');
  expect(layer.classList.contains('top')).toBe(true);
  // later in the DOM than the drawer's layer, so equal stacking can't hide it
  expect(document.querySelector('.dax-layer').compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  esc();
  expect(closeDrawer).not.toHaveBeenCalled();

  render(false);
  esc();
  expect(closeDrawer).toHaveBeenCalledTimes(1);
});
