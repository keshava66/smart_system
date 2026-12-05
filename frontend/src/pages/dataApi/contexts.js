import { createContext } from 'react';

// The page's shared contexts, in a file of their own on purpose. When a
// module is edited during development, Vite re-runs it, and createContext
// makes a new context. If these lived in lib.js, editing any helper there
// gave the reloaded tabs a new PageContext while the page's provider still
// held the old one, so usePage() returned null and the tab crashed. Nothing
// here needs editing, so the contexts stay the same objects.
export const ToastContext = createContext({ toast: () => {} });
export const ConfirmContext = createContext({ confirm: async () => false });
export const PageContext = createContext(null);
