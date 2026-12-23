import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback, useDeferredValue } from 'react';
import { useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { apiEventSource, apiFetch, apiJson, downloadFile } from '../utils/apiClient';
import './ITChecks.css';
import Arrow from '../components/Arrow';
import { BreadcrumbSlot } from '../components/Breadcrumbs';
import { reducedMotion } from '../utils/motion';
import { clusterSize, createField, dotColor, DOT_ORDER, dotStatuses, tablesPerDot } from './dqe/crystalField';

// Icon sprite. Paths are the J&J icon set (same art as /public/icons) inlined so they
// can take currentColor. Rendered once at the top of the page.
const SPRITE = `
<symbol id="itc-shield" viewBox="0 0 32 32"><path d="M13.89 16.92c-1.02-.57-2.35-1.09-4.05-1.37-.12.28-.1.24-.22.52 1.73 1.36 2.98 2.99 3.83 5.21h1.9c1.78-4.91 4.87-7.93 7.05-10.08l-.3-.49c-4.5 1.67-6.72 4.37-8.21 6.21M16.62 2h-1.24C14 4.74 9.12 7 4.59 7v9.07C4.59 19.3 6 22 8.74 24.24L15.38 30h1.24l6.64-5.76C26 22 27.41 19.3 27.41 16.07V7C22.88 7 18 4.74 16.62 2m8.82 14.07c0 2.59-1.12 4.76-3.42 6.64L16 27.93l-6.02-5.22c-2.3-1.88-3.42-4.05-3.42-6.64v-5.16c0-1.15.79-2.16 1.97-2.42 4.02-.87 6.6-2.95 7.47-3.98.86 1.03 3.45 3.11 7.47 3.98 1.18.25 1.97 1.26 1.97 2.42z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-refresh" viewBox="0 0 16 16"><path d="M11.751 9.32a3.988 3.988 0 1 1-.824-3.99l-2.122-.102-.156.883 3.927.692.69-3.918-.881-.164-.633 2.038a4.97 4.97 0 0 0-3.768-1.726C5.236 3.033 3 5.268 3 8.017S5.236 13 7.984 13a4.99 4.99 0 0 0 4.703-3.339z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-play" viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z" fill="currentColor" stroke="none"/></symbol>
<symbol id="itc-clock" viewBox="0 0 32 32"><path d="M17,7h-2V5h2V7z M17,25h-2v2h2V25z M27,17v-2h-2v2H27z M7,17v-2H5v2H7z M17.98,15.96l3.59-4.44l-1.06-1.06l-5.54,4.48v2.11 l0.01-0.01l-0.01,0.01l7.6,6.54l1.06-1.06L17.98,15.96z M30,16c0,7.72-6.28,14-14,14C8.28,30,2,23.72,2,16C2,8.28,8.28,2,16,2 C23.72,2,30,8.28,30,16z M28,16C28,9.38,22.62,4,16,4C9.38,4,4,9.38,4,16C4,22.62,9.38,28,16,28C22.62,28,28,22.62,28,16z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-down" viewBox="0 0 32 32"><path d="M16.3689 24.3333L30.3335 9.66668L28.5613 7.66669L16.3335 18.625L4.1766 7.74083L2.3335 9.66668L16.3689 24.3333Z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-right" viewBox="0 0 32 32"><path d="M24.6666 15.9646L9.99999 2L8 3.77215L18.9583 16L8.07415 28.1569L9.99999 30L24.6666 15.9646Z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-left" viewBox="0 0 32 32"><path d="M8 15.965L22.666 2l2 1.772L13.708 16l10.884 12.157L22.667 30 8 15.965z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-x" viewBox="0 0 32 32"><path d="M18.372 15.987l8.654-8.643-2.372-2.37L16 13.619 7.347 4.975 4.975 7.344l8.654 8.643-8.654 8.644L7.347 27 16 18.356 24.654 27l2.372-2.369-8.654-8.644z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-search" viewBox="0 0 32 32"><path d="M20.08 3.17c-1.61 0-3.18.44-4.55 1.28a8.784 8.784 0 0 0-3.22 3.46 8.746 8.746 0 0 0-.94 4.63c.12 1.6.68 3.14 1.61 4.44.28.41.28.76-.09 1.03-1.89 1.35-3.28.12-5.31 2.15l-4.4 4.42 4.24 4.24 4.44-4.45c2.04-2.04.76-3.39 2.1-5.29.28-.36.62-.38 1.03-.09 1.12.8 2.41 1.32 3.77 1.53 1.36.21 2.75.09 4.05-.34a8.766 8.766 0 0 0 3.46-2.14c.97-.98 1.69-2.17 2.11-3.48.42-1.31.53-2.7.31-4.06a8.792 8.792 0 0 0-1.56-3.76 8.684 8.684 0 0 0-3.1-2.64 8.786 8.786 0 0 0-3.96-.95l.01.02zm0 15.49a6.764 6.764 0 0 1-6.25-4.17 6.675 6.675 0 0 1-.38-3.9c.26-1.31.9-2.51 1.85-3.46.95-.94 2.15-1.59 3.46-1.85a6.72 6.72 0 0 1 3.91.39 6.764 6.764 0 0 1 4.17 6.24c0 1.79-.71 3.51-1.98 4.77a6.802 6.802 0 0 1-4.78 1.98z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-filter" viewBox="0 0 32 32"><path d="M22.4 8.6a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0m1.499.8a3.201 3.201 0 0 1-6.198 0H4.8V7.8h12.9a3.201 3.201 0 0 1 6.199 0h3.3v1.6zM5.599 15h-.8v1.6h3.302a3.201 3.201 0 0 0 6.198 0h12.9V15H14.3a3.201 3.201 0 0 0-6.198 0zm0 7.2h-.8v1.6h12.903a3.201 3.201 0 0 0 6.198 0h3.3v-1.6h-3.3a3.201 3.201 0 0 0-6.198 0zm15.2 2.4a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2m-8-8.8a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-check" viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></symbol>
<symbol id="itc-checkc" viewBox="0 0 16 16"><path d="M5.997,10.29l-2.695-2.43-.71.704,3.404,3.583,7.412-7.589-.705-.705-6.706,6.436Z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-xc" viewBox="0 0 16 16"><path d="M13.833,2.167v11.667H2.167V2.167h11.667M15,1H1v14h14V1h0Z" fill="currentColor" stroke="none" fill-rule="evenodd"/><polygon points="11.301 10.476 8.825 8 11.301 5.524 10.476 4.699 8 7.175 5.524 4.699 4.699 5.524 7.175 8 4.699 10.476 5.524 11.301 8 8.825 10.476 11.301 11.301 10.476" fill="currentColor" stroke="none"/></symbol>
<symbol id="itc-alert" viewBox="0 0 32 32"><path d="M16.01,21.32c-1.01,0-1.82,0.82-1.82,1.82s0.82,1.82,1.82,1.82s1.82-0.82,1.82-1.82S17.02,21.32,16.01,21.32z M15,20h2 c0-4.06,0.99-8,0.99-8h-3.98C14.01,12,15,15.94,15,20z M17.01,3H16h-1.01L2,27.54L2.88,29H16h13.13L30,27.54L17.01,3z M16,27H4.55 L16,5.39L27.45,27H16z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-grid" viewBox="0 0 16 16"><path d="M1,2v12h14V2H1ZM2,13V3h3v10h-3ZM6,13v-5h4v5h-4ZM11,13v-5h3v5h-3ZM14,7H6V3h8v4Z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-bug" viewBox="0 0 24 24"><path d="M2 12C2 6.479 6.479 2 12 2s10 4.479 10 10-4.479 10-10 10S2 17.521 2 12m1.429 0c0 4.729 3.842 8.571 8.571 8.571s8.571-3.85 8.571-8.571S16.73 3.429 12 3.429 3.429 7.27 3.429 12m7.819 1h1.5c0-3.045.742-6 .742-6h-2.985s.742 2.955.742 6m.757.99a1.365 1.365 0 1 0 0 2.73 1.365 1.365 0 0 0 0-2.73" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-ghost" viewBox="0 0 32 32"><path d="M28.98,17c-0.01,6.91-5.86,12.74-12.87,12.74c-7.26,0-13.25-5.94-13.08-13.22l0-0.01c0-6.06,4.41-11.57,11.19-12.68V2.26 l3.76,3.76l-3.76,3.76V8.12c-3.6,0.21-8.8,5.23-7.6,11.23c0.77,3.87,5.9,9.38,12.79,7.58c4.32-1.35,7.25-5.54,7.33-9.94H28.98z M28.55,15.25c-0.11-0.68-0.28-1.36-0.5-2.02l-2.03,0.68c0.18,0.55,0.32,1.11,0.41,1.68L28.55,15.25z M27.28,11.41 c-0.32-0.62-0.69-1.21-1.11-1.76l-1.71,1.28c0.34,0.46,0.65,0.95,0.92,1.47L27.28,11.41z M24.86,8.16c-0.5-0.48-1.04-0.93-1.61-1.32 l-1.22,1.76c0.47,0.33,0.92,0.7,1.34,1.1L24.86,8.16z M21.54,5.84c-0.62-0.3-1.28-0.55-1.94-0.75L19,7.14 c0.55,0.16,1.1,0.37,1.62,0.62L21.54,5.84z M17.12,16.31l-0.6-4.84h-1.75l-0.87,7.08h0.01l1.06,1.06l10-0.87v-1.74L17.12,16.31z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-arrow" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></symbol>
<symbol id="itc-swap" viewBox="0 0 24 24"><path d="M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/></symbol>
<symbol id="itc-rows" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/></symbol>
<symbol id="itc-rows2" viewBox="0 0 24 24"><path d="M4 5h16M4 9h16M4 13h16M4 17h16M4 21h16"/></symbol>
<symbol id="itc-download" viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></symbol>
<symbol id="itc-min" viewBox="0 0 24 24"><path d="M5 12h14"/></symbol>
<symbol id="itc-stop" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/></symbol>
<symbol id="itc-expand" viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></symbol>
<symbol id="itc-shrink" viewBox="0 0 24 24"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></symbol>
<symbol id="itc-db" viewBox="0 0 32 32"><path d="M2,2v6.51c0,1.09,0.89,1.98,1.98,1.98h24.03c1.1,0,1.98-0.89,1.98-1.98V2H2z M5,6.99c-0.55,0-1-0.45-1-1 c0-0.55,0.45-1,1-1s1,0.45,1,1C6,6.54,5.55,6.99,5,6.99z M8,6.99c-0.55,0-1-0.45-1-1c0-0.55,0.45-1,1-1s1,0.45,1,1 C9,6.54,8.55,6.99,8,6.99z M11,6.99c-0.55,0-1-0.45-1-1c0-0.55,0.45-1,1-1s1,0.45,1,1C12,6.54,11.55,6.99,11,6.99z M28,6.99H16v-2 h12V6.99z M2,18.26c0,1.1,0.89,1.98,1.98,1.98h24.03c1.1,0,1.98-0.89,1.98-1.98v-6.51H2V18.26z M16,14.74h12v2H16V14.74z M11,14.74 c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1S10.45,14.74,11,14.74z M8,14.74c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1 S7.45,14.74,8,14.74z M5,14.74c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1S4.45,14.74,5,14.74z M2,28.02C2,29.11,2.89,30,3.98,30 h24.03c1.1,0,1.98-0.89,1.98-1.98v-6.51H2V28.02z M16,24.5h12v2H16V24.5z M11,24.5c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1 C10,24.95,10.45,24.5,11,24.5z M8,24.5c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1C7,24.95,7.45,24.5,8,24.5z M5,24.5 c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1C4,24.95,4.45,24.5,5,24.5z" fill="currentColor" stroke="none" fill-rule="evenodd"/></symbol>
<symbol id="itc-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></symbol>
<symbol id="itc-oracle" viewBox="0 0 24 24"><ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/></symbol>
<symbol id="itc-sqlserver" viewBox="0 0 24 24"><ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/></symbol>
<symbol id="itc-mariadb" viewBox="0 0 24 24"><ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/></symbol>
<symbol id="itc-sf" viewBox="0 0 64 64"><path fill="#29b5e8" stroke="none" d="M 61.063 28.296 L 53.74 32.44 L 61.064 36.583 C 62.927 37.63 63.547005 39.946 62.479 41.749 C 61.412 43.553005 59.053 44.161995 57.191006 43.139 L 44.055996 35.729 C 43.216393 35.26535 42.585705 34.498367 42.293 33.585 C 42.169 33.171 42.094 32.756 42.119 32.366 C 42.119 32.074 42.169 31.781 42.243 31.465 C 42.516 30.538 43.113003 29.709997 44.031 29.198 L 57.165997 21.789 C 59.003 20.741 61.387 21.375 62.455006 23.179 C 63.523 24.983 62.902 27.297 61.039 28.345 Z M 54.111 48.378 L 40.976 40.97 C 40.297543 40.584988 39.518135 40.415157 38.741 40.483 C 36.731 40.629 35.166 42.262 35.166 44.236 L 35.166 59.054005 C 35.166 61.15 36.879 62.831 39.039 62.831 C 41.199 62.831 42.913 61.15 42.913 59.054005 L 42.913 50.768 L 50.263 54.911003 C 52.1 55.959 54.483 55.349 55.550995 53.545998 C 56.619 51.741997 55.998005 49.427002 54.136 48.379 Z M 38.965 33.902 L 33.502 39.239 C 33.353 39.385 33.055 39.531 32.807 39.531 L 31.193 39.531 C 30.97 39.531 30.672 39.41 30.498 39.239 L 25.035 33.902 C 24.873531 33.71902 24.777493 33.487545 24.762 33.244 L 24.762 31.684002 C 24.762 31.464 24.886002 31.172 25.035 31.002003 L 30.498 25.664 C 30.647 25.518002 30.97 25.395998 31.193 25.395998 L 32.807 25.395998 C 33.03 25.395998 33.328 25.518002 33.502 25.664 L 38.965 31.002003 C 39.114 31.148 39.238 31.465 39.238 31.684002 L 39.238 33.244 C 39.238 33.464 39.114 33.755 38.965 33.902 M 34.595 32.415 C 34.595 32.195 34.471 31.903 34.297 31.733 L 32.707 30.197 C 32.559 30.051 32.236 29.929 32.012 29.929 L 31.938 29.929 C 31.715 29.929 31.417002 30.051 31.268 30.197 L 29.678001 31.733 C 29.529 31.903 29.404999 32.196 29.404999 32.415 L 29.404999 32.464 C 29.404999 32.684 29.529 32.976 29.678001 33.122 L 31.268 34.657 C 31.416 34.804 31.739 34.925 31.938 34.925 L 32.012 34.925 C 32.236 34.925 32.534 34.804 32.708 34.657 L 34.297 33.122 C 34.446 32.976 34.595 32.659 34.595 32.464 Z M 9.889 16.476 L 23.024 23.886002 C 23.719 24.276 24.514 24.445997 25.259 24.373 C 27.269 24.226 28.834 22.593 28.834 20.595 L 28.834 5.778 C 28.834 3.706 27.096 2 24.961 2 C 22.826 2 21.087 3.682 21.087 5.778 L 21.087 14.064 L 13.737001 9.921 C 11.9 8.873 9.542 9.506 8.45 11.31 C 7.382 13.113 8.003 15.428 9.865 16.476 Z M 38.741 24.397 C 39.51732 24.4528 40.293274 24.28372 40.976 23.91 L 54.111 16.5 C 55.972996 15.453 56.594 13.138 55.526 11.334 C 54.458 9.531 52.1 8.921 50.238 9.945 L 42.888 14.088 L 42.888 5.802 C 42.888 3.73 41.15 2.024 39.014 2.024 C 36.879 2.024 35.141 3.706 35.141 5.802 L 35.141 20.619 C 35.141 22.618 36.705 24.251 38.717 24.397 Z M 25.284 40.482 C 24.506866 40.414158 23.727457 40.58399 23.049002 40.969 L 9.914 48.38 C 8.077 49.427002 7.431 51.741997 8.499 53.545998 C 9.566 55.349 11.924999 55.959 13.787001 54.911003 L 21.137 50.768 L 21.137 59.054005 C 21.137 61.15 22.875 62.831 25.01 62.831 C 27.145 62.831 28.884 61.15 28.884 59.054005 L 28.884 44.235004 C 28.884 42.237 27.294 40.604 25.308 40.482 Z M 21.708002 33.56 C 21.832 33.146 21.882 32.732 21.882 32.342 C 21.882 32.05 21.832 31.757 21.732 31.44 C 21.467594 30.473928 20.82282 29.656324 19.945 29.174 L 6.81 21.763998 C 4.948 20.717 2.59 21.351 1.521 23.154 C 0.454 24.958 1.075 27.273 2.937 28.321 L 10.262 32.464 L 2.937 36.607 C 1.075 37.655 0.454 39.97 1.52 41.774 C 2.586 43.578 4.947 44.186 6.81 43.163 L 19.944 35.753 C 20.789692 35.296703 21.422684 34.526917 21.707 33.609 Z"/></symbol>`;

const Ico = ({ n, className = '', style }) => (
  <svg className={`i ${className}`} style={style} aria-hidden="true"><use href={`#itc-${n}`} /></svg>
);
// A checkbox when it has its own onClick; otherwise only the mark inside a
// button that carries the state (aria-pressed) itself.
const Tick = ({ on, onClick, label }) => (onClick ? (
  <span className={`check${on ? ' on' : ''}`} onClick={onClick} role="checkbox" aria-checked={!!on} aria-label={label} tabIndex={0}
    onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onClick(e); } }}>
    <svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10" /></svg>
  </span>
) : (
  <span className={`check${on ? ' on' : ''}`} aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10" /></svg></span>
));

// ─── floating boxes (tooltips) ────────────────────────────────────────────────
// Everything that floats is placed in JS against the visible page area (.itc on screen),
// not the window: the app sidebar covers anything that pokes out to the left, and scroll
// boxes clip anything drawn with CSS ::after. Above the anchor by default, below when there
// is no room, always nudged sideways to stay fully on screen.
// In the header bar (.itc-bar) the area is the bar plus the page under it, so a tip
// there drops below its button instead of being squeezed on top of it.
function visibleArea(el) {
  const host = el?.closest('.itc:not(.itc-bar)') || el?.closest('.bc')?.parentElement || document.body;
  const r = host.getBoundingClientRect();
  return {
    left: Math.max(r.left, 0) + 8, right: Math.min(r.right, window.innerWidth) - 8,
    top: Math.max(r.top, 0) + 8, bottom: Math.min(r.bottom, window.innerHeight) - 8,
  };
}
function placeFloating(anchor, box, area, gap = 8) {
  const w = box.width, h = box.height;
  const left = Math.max(area.left, Math.min(area.right - w, anchor.left + anchor.width / 2 - w / 2));
  let top = anchor.top - gap - h;
  if (top < area.top) top = Math.min(anchor.bottom + gap, area.bottom - h);
  return { left, top };
}
// Place `boxRef` next to `anchor` (a DOMRect) after every render, before paint. Written to the
// DOM directly: the box has to be measured at the top-left corner first (near an edge a fixed
// box shrinks to the room left), and React would skip re-applying an unchanged style.
function useFloating(boxRef, anchor, gap) {
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    if (!anchor) { el.style.left = '-9999px'; el.style.top = '-9999px'; return; }
    el.style.left = '0px'; el.style.top = '0px';
    const { left, top } = placeFloating(anchor, el.getBoundingClientRect(), visibleArea(el), gap);
    el.style.left = `${left}px`; el.style.top = `${top}px`;
  });
}

// One tooltip for every [data-tip] on the page, on hover and on keyboard focus.
function HoverTips() {
  const [tip, setTip] = useState(null); // { text, rect }
  const boxRef = useRef(null);
  useEffect(() => {
    const root = boxRef.current?.closest('.itc');
    if (!root) return undefined;
    const find = (e) => { const el = e.target?.closest?.('[data-tip]'); return el && root.contains(el) ? el : null; };
    const show = (e) => {
      const el = find(e);
      const text = el?.getAttribute('data-tip');
      setTip(text ? { text, rect: el.getBoundingClientRect(), el } : null);
    };
    const out = (e) => { const el = find(e); if (el && !el.contains(e.relatedTarget)) setTip(null); };
    const hide = () => setTip(null);
    root.addEventListener('mouseover', show);
    root.addEventListener('mouseout', out);
    root.addEventListener('focusin', show);
    root.addEventListener('focusout', hide);
    root.addEventListener('mousedown', hide);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      root.removeEventListener('mouseover', show);
      root.removeEventListener('mouseout', out);
      root.removeEventListener('focusin', show);
      root.removeEventListener('focusout', hide);
      root.removeEventListener('mousedown', hide);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, []);
  // the element under the pointer can change its tip (a button that becomes ready) or go away
  useEffect(() => {
    const el = tip?.el;
    if (!el || typeof MutationObserver === 'undefined') return undefined;
    const sync = () => {
      const text = el.isConnected ? el.getAttribute('data-tip') : null;
      setTip((t) => (t?.el !== el ? t : text ? (text === t.text ? t : { ...t, text }) : null));
    };
    const mo = new MutationObserver(sync);
    mo.observe(el, { attributes: true, attributeFilter: ['data-tip'] });
    if (el.parentNode) mo.observe(el.parentNode, { childList: true });
    return () => mo.disconnect();
  }, [tip?.el]);
  useFloating(boxRef, tip?.rect, 6);
  return <div ref={boxRef} className={`hovertip${tip ? ' show' : ''}`} role="tooltip">{tip?.text}</div>;
}

// ─── status bits ─────────────────────────────────────────────────────────────
const LABEL = {
  PASSED: 'Passed', CRITICAL: 'Critical', WARNING: 'Warning', FAULTY: 'Faulty', ERROR: 'Error', TIMEOUT: 'Timeout',
  TABLE_NOT_FOUND: 'Not found', RUNNING: 'Validating', MATCH: 'Match', MISMATCH: 'Mismatch',
  DEFINITION_MISMATCH: 'Definition mismatch', NONE: 'None',
  PASS: 'Pass', FAIL: 'Fail', VALIDATION_FAILED: 'Nulls found', UNKNOWN: 'Not checked',
};
// CRITICAL = row counts differ; WARNING = rows match but something else differs (columns, nulls,
// duplicates, distinct counts). Same grading in the batch script and in re-validate.
const SEVERITY = { CRITICAL: 0, ERROR: 1, FAULTY: 2, WARNING: 3, TABLE_NOT_FOUND: 4, TIMEOUT: 5, PASSED: 6 };
const tileOf = (s) => (s === 'TIMEOUT' || s === 'TABLE_NOT_FOUND' ? 'MISSING' : s);
const TILES = [
  { k: 'ALL', name: 'All tables', ic: 'grid' },
  { k: 'PASSED', name: 'Passed', ic: 'checkc' },
  { k: 'CRITICAL', name: 'Critical', ic: 'xc' },
  { k: 'WARNING', name: 'Warnings', ic: 'alert' },
  { k: 'FAULTY', name: 'Faulty', ic: 'clock' },
  { k: 'ERROR', name: 'Errors', ic: 'bug' },
  { k: 'MISSING', name: 'Not found / timeout', ic: 'ghost' },
];
const TILE_NAME = Object.fromEntries(TILES.map((t) => [t.k, t.name]));
const COLOR = { PASSED: 'var(--green)', CRITICAL: 'var(--red)', WARNING: 'var(--warn)', FAULTY: 'var(--orange)', ERROR: 'var(--violet)', MISSING: 'var(--slate-light)' };
const CELL = { PASSED: 'var(--green-light)', CRITICAL: 'var(--red)', WARNING: 'var(--warn)', FAULTY: 'var(--orange)', ERROR: 'var(--violet)', TIMEOUT: 'var(--slate-light)', TABLE_NOT_FOUND: 'var(--slate-light)' };
const SPECTRUM = ['PASSED', 'WARNING', 'MISSING', 'FAULTY', 'ERROR', 'CRITICAL'];
const Status = ({ s }) => <span className={`status ${s}`}><i />{LABEL[s] || s || 'Unknown'}</span>;

// the sources the run endpoint knows about (_IT_DB_LABEL in app.py)
const RUN_DBS = [
  { id: 'insight7', label: 'Insight7' },
  { id: 'rimdocs', label: 'RIMDocs' },
  { id: 'haq', label: 'HAQ' },
  { id: 'lift', label: 'Lift' },
];

// ─── small helpers ───────────────────────────────────────────────────────────
const fmt = (n) => (Number(n) || 0).toLocaleString('en-US');
// 52,170,083 → "52.17M"; <Num> cross-fades to the exact figure on hover
const SHORT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const compact = (n) => SHORT.format(Number(n) || 0);
const Num = ({ v }) => {
  const s = compact(v), e = fmt(v);
  if (s === e) return <span>{e}</span>; // small numbers: nothing to swap
  return <span className="num-x"><span className="s" aria-hidden="true">{s}</span><span className="e">{e}</span></span>;
};
function toTime(s) {
  if (!s) return 0;
  const str = /^\d{4}-\d\d-\d\d \d/.test(s) ? s.replace(' ', 'T') : s;
  const t = Date.parse(str);
  return Number.isNaN(t) ? 0 : t;
}
function ago(ts) {
  if (!ts) return '-';
  const m = Math.round((Date.now() - ts) / 60e3);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
const stamp = (ts) => (ts ? new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const shortDate = (s) => (s ? new Date(toTime(s)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const uniq = (a) => [...new Set(a.filter(Boolean))].sort();

// One card per source database, never per environment: Insight7_DEV and Insight7_PROD are both
// "Insight7", PIPE_RIMDocs_PROD (a Pipeline Studio run) is "RIMDocs", HAQ_DEV/HAQ_PROD are "HAQ",
// Lift_DEV/Lift_PROD are "Lift".
function sourceOf(raw) {
  const s = (raw || '').toLowerCase();
  if (s.includes('rim')) return 'RIMDocs';
  if (s.includes('insight')) return 'Insight7';
  if (s.includes('haq')) return 'HAQ';
  if (s.includes('lift')) return 'Lift';
  return raw || 'Unknown';
}
// ponytail: old report rows don't carry the source engine, so map by name. Add here if more sources show up.
const engineOf = (src) => (/^haq/i.test(src || '') ? 'MariaDB' : /lift/i.test(src || '') ? 'SQL Server' : 'Oracle');
// Logos per engine, from public/: oracle.png, mariadb.png, sqlserver.png (Lift).
// A missing file falls back to the plain database icon.
function SrcIco({ src }) {
  const e = engineOf(src); const k = e.toLowerCase().replace(/\s/g, '');
  const [img, setImg] = useState(true); // falls back to the plain icon until the logo file exists
  return (
    <span className={`db eng ${k}${img ? ' logo' : ''}`} data-tip={e}>
      {img ? <img src={`/${k}.png`} alt={e} onError={() => setImg(false)} /> : <Ico n={k} />}
    </span>
  );
}
const abbr = (src) => (src === 'Insight7' ? 'I7' : src === 'RIMDocs' ? 'RD' : src.slice(0, 2).toUpperCase());

// ─── review before a run ─────────────────────────────────────────────────────
// One source's review (POST /api/it-validation-plan, answered as a stream because listing tables can
// take minutes). onStep gets what the server is doing meanwhile: { step, state, ... } (RX_READ_STEPS). Resolves with { label, source_type, origin, pipelines: [{ status, source_*, snowflake_*, tables }] }.
// origin: { kind: 'streamsets', selection, matched, extracted } when the pipelines were read from StreamSets just now,
// { kind: 'file', path, matched, extracted, stale } when the report file says which ones: they're read from StreamSets too,
// but for the `stale` [{ name, reason }], validated from the file's saved copy. Either can have `added` [{ id, name }], pipelines
// only earlier runs knew about, `not_added` [{ name, reason }], and `unchecked` when the earlier runs couldn't be read.
// null means that side couldn't be listed, which is neither found nor missing. A query has no source table to look for.
function markUnchecked(plan) {
  plan.pipelines?.forEach((p) => p.tables?.forEach((t) => {
    t.unchecked = t.in_snowflake == null || (t.in_source == null && !p.query_based);
  }));
  return plan;
}
function fetchReview(db, onStep) {
  let es;
  const promise = new Promise((resolve, reject) => {
    es = apiEventSource('/api/it-validation-plan', { method: 'POST', body: { db, steps: true } });
    es.onmessage = (e) => {
      let d;
      try { d = JSON.parse(e.data); } catch { return; }
      if (d.type === 'step') { onStep(d); return; }
      es.close();
      if (d.type === 'plan') resolve(markUnchecked(d)); else reject(new Error(d.message || 'The review failed'));
    };
    es.onerror = (e) => { es.close(); reject(new Error(e?.message || 'Lost the connection to the server')); };
    es.onend = () => reject(new Error('The server closed the connection before the review finished'));
  });
  return { promise, close: () => es?.close() };
}

const dotted = (...parts) => parts.filter(Boolean).join('.');
// A source can start once its review answered and at least one pipeline is ready.
const reviewReady = (r) => r?.status === 'ready' && r.plan.pipelines.some((p) => p.status === 'READY');
const REVIEW_SHOWN = 300; // tables listed per pipeline before "Show all"
const RX_STEPS = ['Sources', 'Review', 'Run'];
const rxN = (n, one) => `${fmt(n)} ${one}${n === 1 ? '' : 's'}`;
// not found on one side (or both). A table read from another database was found, so it only gets a tag
const rxMissing = (t) => t.in_source === false || t.in_snowflake === false;
const rxTone = (v) => (v == null ? 'none' : v >= 0.95 ? 'ok' : v >= 0.7 ? 'warn' : 'bad');

// go[i]: what a click on step i does, or null when it can't be opened from here (tip[i] says why)
function RxSteps({ at, go, tip }) {
  return (
    <ol className="rx-steps" aria-label="Steps">
      {RX_STEPS.map((s, i) => (
        <li key={s} className={i < at ? 'done' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}>
          {i === at ? s : <button type="button" disabled={!go[i]} onClick={go[i] || undefined} data-tip={tip[i]}>{s}</button>}
        </li>
      ))}
    </ol>
  );
}

// middle and radius of `el` inside `root`, from layout only (a dialog still scaling in doesn't skew it)
function placeIn(el, root) {
  let x = 0, y = 0;
  for (let e = el; e && e !== root; e = e.offsetParent) { x += e.offsetLeft; y += e.offsetTop; }
  return { x: x + el.offsetWidth / 2, y: y + el.offsetHeight / 2, r: el.offsetWidth / 2 };
}

/**
 * Runs the crystal picture behind a stage while `active`. The stage marks where things go with empty
 * elements: [data-disc="<source>"] for each cluster and [data-core] for the crystal, so the layout
 * stays in CSS and the drawing follows it at any size.
 */
function useCrystal(stageRef, { active, sources, picked }) {
  const field = useRef(null);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  useEffect(() => {
    const stage = stageRef.current;
    if (!active || !stage || typeof ResizeObserver === 'undefined') return undefined;
    const f = createField(stage.querySelector('canvas'), { sources });
    if (!f) return undefined;
    field.current = f;
    if (pickedRef.current?.length) f.setPicked(pickedRef.current, { instant: true });
    const measure = () => {
      const core = stage.querySelector('[data-core]');
      if (!core?.offsetWidth) return;
      f.measure({ w: stage.clientWidth, h: stage.clientHeight, core: placeIn(core, stage),
        src: Object.fromEntries([...stage.querySelectorAll('[data-disc]')].map((el) => [el.dataset.disc, placeIn(el, stage)])) });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(stage);
    stage.querySelectorAll('[data-disc], [data-core]').forEach((el) => ro.observe(el));
    measure();
    return () => { ro.disconnect(); f.destroy(); field.current = null; };
  }, [stageRef, active, sources]);
  const key = picked?.join('|');
  useEffect(() => { field.current?.setPicked(pickedRef.current || []); }, [key]);
  return field;
}

// a figure that counts up or down to its new value
function RxCount({ value }) {
  const ref = useRef(null);
  const shown = useRef(value);
  useLayoutEffect(() => {
    const from = shown.current, el = ref.current;
    if (from === value || reducedMotion()) { shown.current = value; return undefined; }
    let raf = 0;
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, Math.max(0, now - t0) / 1300);
      shown.current = Math.round(from + (value - from) * (1 - (1 - t) ** 3));
      el.textContent = fmt(shown.current);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    el.textContent = fmt(from);
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span className="big" ref={ref}>{fmt(value)}</span>;
}

// Step 1. Every table is a dot. Pick a source and its tables fly to Snowflake and grow the crystal.
// A run also takes the pipelines earlier runs validated, so a last run that covered fewer doesn't lower the count.
function RxStage({ active, sel, onToggle, last, health, counts, statuses }) {
  const stageRef = useRef(null);
  const tables = useMemo(() => Object.fromEntries(RUN_DBS.map((d) => [d.id, Math.max(last[d.label]?.tables || 0, counts[d.label] || 0)])), [last, counts]);
  const per = tablesPerDot(Object.values(tables));
  const sources = useMemo(() => RUN_DBS.map((d) => ({ id: d.id, dots: dotStatuses(tables[d.id], statuses[d.label], per) })), [tables, statuses, per]);
  const biggest = Math.max(...Object.values(tables));
  // the color key: only results these sources have, those that share a gray under one name
  const key = useMemo(() => {
    const seen = new Set(sources.flatMap((x) => x.dots));
    const by = new Map();
    [...DOT_ORDER, 'UNKNOWN'].filter((k) => seen.has(k)).forEach((k) => {
      const name = k === 'UNKNOWN' ? 'No result yet' : LABEL[k];
      by.set(dotColor(k), by.has(dotColor(k)) ? `${by.get(dotColor(k))} / ${name.toLowerCase()}` : name);
    });
    return [...by];
  }, [sources]);
  const picked = RUN_DBS.filter((d) => sel[d.id]);
  const field = useCrystal(stageRef, { active, sources, picked: picked.map((d) => d.id) });
  const inbound = picked.reduce((t, d) => t + tables[d.id], 0);
  const unknown = picked.filter((d) => !tables[d.id]).map((d) => d.label);
  const look = (e) => {
    const b = stageRef.current.getBoundingClientRect();
    field.current?.look(((e.clientX - b.left) / b.width) * 2 - 1, ((e.clientY - b.top) / b.height) * 2 - 1);
  };
  return (
    <div className="rx-stage" ref={stageRef} onPointerMove={look} onPointerLeave={() => field.current?.look(0, 0)}>
      <canvas aria-hidden="true" />
      <div className="rx-nodes" role="group" aria-label="Sources">
        {RUN_DBS.map((d, i) => {
          const on = !!sel[d.id];
          const lr = last[d.label];
          const v = counts[d.label] ? health[d.label] : null;
          const point = (id) => () => field.current?.setHover(id);
          return (
            <button type="button" key={d.id} className={`rx-node-s ${i < RUN_DBS.length / 2 ? 'l' : 'r'}${on ? ' on' : ''}`} aria-pressed={on}
              onClick={() => onToggle(d.id)} onPointerEnter={point(d.id)} onPointerLeave={point(null)} onFocus={point(d.id)} onBlur={point(null)}>
              <span className={`rx-disc${tables[d.id] ? '' : ' empty'}`} data-disc={d.id} style={{ '--k': clusterSize(tables[d.id], biggest) }}><Tick on={on} /></span>
              <span className="rx-lab">
                <SrcIco src={d.label} />
                <span className="tx"><b>{d.label}</b><span>{engineOf(d.label)}</span></span>
                <span className="fig">
                  <b className={rxTone(v)}>{v == null ? '-' : `${Math.round(v * 100)}%`}</b>
                  <span>{v == null ? 'no results yet' : 'in sync'}</span>
                </span>
                <span className="when" data-tip={lr?.tables != null ? `${rxN(lr.tables, 'table')} in its last full run` : undefined}>
                  {lr ? `Last run ${ago(lr.at)}` : 'Never run from here'}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <div className={`rx-target${picked.length ? ' on' : ''}`}>
        <span className="rx-core" data-core="" aria-hidden="true" />
        {picked.length ? (
          <>
            {inbound > 0 && <RxCount value={inbound} />}
            <span className="cap">
              {inbound > 0 && <>{inbound === 1 ? 'table' : 'tables'} to check against <b>Snowflake</b></>}
              {unknown.length > 0 && <>{inbound > 0 ? ', plus ' : ''}{unknown.join(' and ')}{inbound > 0 ? ', not counted until its first run' : ' has no run yet, so its tables are counted when it starts'}</>}
            </span>
          </>
        ) : <><b className="ask">Pick your sources</b><span className="cap">Their tables gather here to be checked against <b>Snowflake</b></span></>}
      </div>
      <p className="rx-key">{per === 1 ? 'Each dot is a table' : `Each dot is up to ${per} tables`}{key.map(([color, name]) => <span key={name}><i style={{ background: color }} />{name}</span>)}</p>
    </div>
  );
}

// What the server does before the review is ready, in order. Each gives [text, note] for its state
// (undefined = not there yet). StreamSets only shows when something is read from it.
const RX_READ_STEPS = [
  ['runs', (s) => (s?.state === 'done' ? ['Checked earlier runs', s.pipelines ? `${rxN(s.pipelines, 'pipeline')} known` : 'nothing saved yet']
    : s?.state === 'warn' ? ["Couldn't read earlier runs", 'going on without them'] : ['Checking earlier runs'])],
  ['streamsets', (s) => (s?.state === 'done' ? ['Read from StreamSets', rxN(s.pipelines, 'pipeline')]
    : s?.state === 'warn' ? (s.of ? ['Read from StreamSets', `${s.pipelines} of ${rxN(s.of, 'pipeline')}`] : ["Couldn't read from StreamSets", 'using the report file'])
      : ['Reading from StreamSets', s?.of ? rxN(s.of, 'pipeline') : undefined])],
  ['source', (s, engine) => [`${{ now: 'Connecting', done: 'Connected', bad: "Couldn't connect" }[s?.state] || 'Connect'} to ${engine}`]],
  ['snowflake', (s) => [`${{ now: 'Connecting', done: 'Connected', bad: "Couldn't connect" }[s?.state] || 'Connect'} to Snowflake`]],
  ['tables', (s) => (s ? ['Listing the tables', s.done ? `${fmt(s.tables)} so far${s.of > 1 ? `, ${s.done} of ${s.of} pipelines` : ''}` : undefined] : ['List the tables'])],
];

// While a source is being read. The picture follows the real steps: a side calls out while it's connecting, its line
// fills in once it has, and with both connected the tables come in from both ends.
function RxReading({ label, engine, since, steps }) {
  // a source's "auto_add": false skips the look at earlier runs
  const shown = RX_READ_STEPS.filter(([id]) => steps?.[id] || (id !== 'streamsets' && (id !== 'runs' || !steps)));
  const src = steps ? steps.source?.state || 'wait' : 'now', sf = steps ? steps.snowflake?.state || 'wait' : 'now';
  const end = (state) => (state === 'done' || state === 'bad') && <i className={`mark ${state}`}><Ico n={state === 'done' ? 'check' : 'x'} /></i>;
  return (
    <div className="rx-scan" role="status">
      <div className={`rx-link${steps?.tables ? ' both' : ''}`} aria-hidden="true">
        <span className={`end src ${src}`}><span className="rx-pod"><SrcIco src={label} />{end(src)}</span>{engine}</span>
        <span className={`wire ${src}`} />
        <span className="hub"><svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3.1-3.1a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3.1 3.1a4 4 0 0 0 5.7 5.7l1-1" /></svg></span>
        <span className={`wire sf ${sf}`} />
        <span className={`end sf ${sf}`}><span className="rx-pod"><svg><use href="#itc-sf" /></svg>{end(sf)}</span>Snowflake</span>
      </div>
      <b>Reading {label} <RxClock since={since} /></b>
      {steps ? (
        <ol className="rx-todo">
          {shown.map(([id, say]) => {
            const s = steps[id];
            const [text, note] = say(s, engine);
            return (
              <li key={id} className={s?.state || 'wait'}>
                <i aria-hidden="true">{s?.state === 'done' ? <Ico n="check" /> : s?.state === 'warn' ? <Ico n="alert" /> : s?.state === 'bad' ? <Ico n="x" /> : null}</i>
                {text}{note && <span>{note}</span>}
              </li>
            );
          })}
        </ol>
      ) : <p>Connecting to {engine} and Snowflake, reading the pipelines and listing every table on both sides. Nothing is compared yet.</p>}
    </div>
  );
}

// seconds since the review of a source started
function RxClock({ since }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.round((Date.now() - since) / 1000));
  return <span className="rx-clock" aria-hidden="true">{s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`}</span>;
}

// what a set of pipelines holds
function rxCount(pipelines) {
  const ready = pipelines.filter((p) => p.status === 'READY');
  const tables = ready.flatMap((p) => p.tables || []);
  return {
    ready: ready.length, failed: pipelines.length - ready.length, tables: tables.length,
    noSf: tables.filter((t) => t.in_snowflake === false).length,
    noSrc: tables.filter((t) => t.in_source === false).length,
    other: tables.filter((t) => t.source_database).length,
    unchecked: tables.filter((t) => t.unchecked).length,
    missing: tables.filter(rxMissing).length,   // each table once: one can be missing on both sides
  };
}
const rxSummary = (r) => (r?.status === 'ready' ? rxCount(r.plan.pipelines) : null);

const rxPipeKey = (p) => `${p.pipeline_number}|${p.pipeline_name}`;
// StreamSets names are long and have no spaces: let them wrap after an underscore
const wrapName = (name) => String(name).split(/(?<=_)/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

// Left side of the review: the sources, and under the open one its pipelines
function RxSide({ review, active, onPick, pipe, onPipe, skip, onSkip }) {
  const many = Object.keys(review).length > 1;
  const ref = useRef(null);
  // on small screens this is one row to swipe: the picked source, with its pipelines after it, comes to the front
  useEffect(() => { ref.current.querySelector('.rx-src.on')?.scrollIntoView?.({ block: 'nearest', inline: 'start' }); }, [active]);
  return (
    <nav className="rx-side" aria-label="Sources and pipelines" ref={ref}>
      {Object.keys(review).map((d) => {
        const r = review[d];
        const label = RUN_DBS.find((x) => x.id === d)?.label || d;
        const s = rxSummary(r);
        const ok = reviewReady(r);
        const on = active === d;
        const state = r.status === 'loading' ? 'scan' : ok ? 'ok' : 'bad';
        const origin = r.plan?.origin;
        const pipelines = r.plan?.pipelines || [];
        return (
          <section key={d} className={`rx-src ${state}${on ? ' on' : ''}${skip.has(d) ? ' off' : ''}`}>
            <div className="rx-src-h">
              <button type="button" className="rx-src-b" onClick={() => { onPick(d); onPipe(null); }} aria-current={on ? 'true' : undefined}>
                <SrcIco src={label} />
                <span className="tx">
                  <b>{label}</b>
                  <span>{r.status === 'loading' ? <>Reading <RxClock since={r.since} /></>
                    : r.status === 'error' ? "Can't run" : ok ? `${rxN(s.tables, 'table')}, ${rxN(s.ready, 'pipeline')}` : 'Nothing to validate'}</span>
                </span>
              </button>
              {ok && <RxAdded label={label} origin={origin} />}
              {ok && many && (
                <label className="rx-sw" data-tip={skip.has(d) ? 'Not in this run' : 'In this run'}>
                  <input type="checkbox" checked={!skip.has(d)} onChange={() => onSkip(d)} aria-label={`Include ${label} in the run`} />
                  <i />
                </label>
              )}
            </div>
            {on && origin && (
              <p className="rx-origin">{origin.extracted > 0 || origin.kind === 'streamsets'
                ? <><i />{origin.extracted === origin.matched ? 'Read live from StreamSets' : `${fmt(origin.extracted)} of ${fmt(origin.matched)} read live from StreamSets`}</>
                : 'From the saved report file'}</p>
            )}
            {on && pipelines.length > 0 && (
              <ul className="rx-plist">
                {pipelines.length > 1 && (
                  <li><button type="button" className={`rx-p${pipe === null ? ' on' : ''}`} aria-pressed={pipe === null} onClick={() => onPipe(null)}>
                    <b>All pipelines</b><span className="n">{fmt(s.tables)}</span>
                  </button></li>
                )}
                {pipelines.map((p) => {
                  const c = rxCount([p]);
                  const key = rxPipeKey(p);
                  const one = pipelines.length === 1 || pipe === key;
                  return (
                    <li key={key}><button type="button" className={`rx-p${one ? ' on' : ''}`} aria-pressed={one} onClick={() => onPipe(key)}>
                      <b>{wrapName(p.pipeline_name)}</b>
                      {p.status === 'READY' && <span className="n">{fmt(c.tables)}</span>}
                      {p.status !== 'READY' ? <em className="bad">Can&apos;t run</em> : (c.missing > 0 || c.unchecked > 0) && <em>{[c.missing > 0 && `${fmt(c.missing)} not found`, c.unchecked > 0 && `${fmt(c.unchecked)} not checked`].filter(Boolean).join(', ')}</em>}
                    </button></li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
    </nav>
  );
}

const rxCell = (t) => (t.in_snowflake === false ? 'bad' : t.in_source === false ? 'warn' : t.unchecked ? 'none' : t.source_database ? 'info' : '');
const rxKey = (p, t) => `${p.pipeline_number}|${t.source}|${t.snowflake}`;

// A honeycomb with one cell per table in view, in the order of the list. The ones a filter or search leaves out fade, and
// a click goes to the table's row. Mouse only, the list has the same tables for keyboards and screen readers.
function RxMap({ pipelines, engine, picks, onJump }) {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const cells = pipelines.flatMap((p) => (p.tables || []).map((t) => ({ p, t })));
  // every other row sits half a cell in, and the cells stretch a little so the widest row fills the width
  // the biggest cell that shows them all without scrolling, down to one that can still be clicked
  const fit = (size) => Math.max(1, Math.floor(width / size - 0.5));
  const cols = fit([26, 20, 17, 14].find((size) => size * (Math.ceil(cells.length / fit(size)) * 0.866 + 0.4) < 116) || 12);
  const w = width / (cols + 0.5);
  const rows = Math.ceil(cells.length / cols);
  return (
    <div className="rx-map" aria-hidden="true" ref={ref}>
      <div style={{ '--w': `${w}px`, height: w * (rows * 0.866 + 0.289) }}>
        {cells.map(({ p, t }, i) => {
          const row = Math.floor(i / cols);
          return (
            <i key={`${rxKey(p, t)}|${i}`} className={`${rxCell(t)}${picks(t) ? '' : ' dim'}`} data-tip={`${t.source}: ${rxWhy(t, engine) || 'found on both sides'}`}
              style={{ left: w * ((i % cols) + (row % 2) / 2), top: w * row * 0.866 }} onClick={() => onJump(rxKey(p, t))} />
          );
        })}
      </div>
    </div>
  );
}
// for buttons that go away when pressed: keeps the keyboard in the dialog
const rxKeepFocus = (e) => e.currentTarget.closest('.rx-pane')?.focus();
const rxWhy = (t, engine) => [t.unchecked && 'not checked', t.in_snowflake === false && 'not in Snowflake', t.in_source === false && `not in ${engine}`,
  t.source_database && `read from ${t.source_database}`].filter(Boolean).join(', ');

// the same for one pipeline, next to its name
function rxNote(p, label, origin) {
  const where = rxOriginNote(p, label, origin);
  if (!p.other_schemas?.length && !p.notes?.length) return where;
  return (
    <>
      {where}
      {p.notes?.map((n) => <p key={n}>{n}</p>)}
      {p.other_schemas?.length > 0 && <p><b>Only {p.source_schema} is validated.</b> This pipeline also reads {p.other_schemas.join(', ')}.</p>}
    </>
  );
}
function rxOriginNote(p, label, origin) {
  const where = origin?.kind === 'streamsets' ? 'config' : 'report file';
  const old = origin?.stale?.find((x) => x.name === p.pipeline_name);
  if (old) return <p><b>Not read from StreamSets.</b> The copy saved in the {label} report file is used, which can be old. Reason: {old.reason}</p>;
  return origin?.added?.some((x) => x.name === p.pipeline_name)
    ? <p><b>Added for you.</b> It isn&apos;t in the {label} {where}, but earlier runs validated it.</p> : null;
}

// where a pipeline reads and writes
function RxRoute({ p, engine }) {
  return (
    <span className="rx-route">
      <span data-tip={p.source_server ? `Server ${p.source_server}` : undefined}>{engine} <b>{dotted(...new Set([p.source_database, p.source_schema]))}</b></span>
      <Ico n="arrow" />
      <span>Snowflake <b>{dotted(p.snowflake_database, p.snowflake_schema)}</b></span>
    </span>
  );
}

// One pipeline's tables. `titled`: several are listed, so each says its name and databases above its tables.
function RxGroup({ p, engine, tables, titled, jump, note }) {
  const [all, setAll] = useState(false);
  const listRef = useRef(null);
  // a cell of the map was clicked: show as far as its row, then go there
  const jumpAt = jump ? tables.findIndex((t) => rxKey(p, t) === jump.key) : -1;
  useEffect(() => {
    if (jumpAt < 0) return undefined;
    if (jumpAt >= REVIEW_SHOWN) setAll(true);
    const t = setTimeout(() => listRef.current?.querySelector('.hit')?.scrollIntoView?.({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' }), 30);
    return () => clearTimeout(t);
  }, [jumpAt, jump]);
  const shown = all ? tables : tables.slice(0, REVIEW_SHOWN);
  return (
    <section className="rx-grp">
      {titled && (
        <header><b data-tip={p.pipeline_name}>{p.pipeline_name}</b>{note && <RxWarn label={`About ${p.pipeline_name}`}>{note}</RxWarn>}{p.status === 'READY' && <RxRoute p={p} engine={engine} />}</header>
      )}
      {p.status !== 'READY' ? <p className="rx-cant"><Ico n="alert" />{p.error || "This pipeline can't be validated"}</p> : (
        <ol ref={listRef} aria-label={`Tables in ${p.pipeline_name}`}>
          {shown.map((t, i) => (
            <li key={`${t.source}|${t.snowflake}`} className={`rx-row${rxMissing(t) ? ' miss' : ''}${jumpAt === i ? ' hit' : ''}`}>
              <span className="ix">{i + 1}</span>
              <span className={`nm${t.in_source === false ? ' gone' : ''}`} data-tip={t.source}>{t.source}</span>
              <Ico n="arrow" />
              <span className={`nm${t.in_snowflake === false ? ' gone' : ''}`} data-tip={t.snowflake}>{t.snowflake}</span>
              <span className="st">
                {t.in_snowflake === false && <i className="bad">Not in Snowflake</i>}
                {t.in_source === false && <i className="warn">Not in {engine}</i>}
                {t.source_database && <i className="info" data-tip="Not in the pipeline's own database, read from this one">From {t.source_database}</i>}
                {t.unchecked && <i className="none">{t.in_snowflake == null ? 'Snowflake' : engine} not checked</i>}
                {!rxCell(t) && <i className="ok"><Ico n="check" />Found</i>}
              </span>
            </li>
          ))}
        </ol>
      )}
      {tables.length > shown.length && <button type="button" className="rx-more" onClick={(e) => { rxKeepFocus(e); setAll(true); }}>Show all {fmt(tables.length)} tables</button>}
    </section>
  );
}

// A warning icon that opens its message: on hover or focus, and a click keeps it open (Esc or a click elsewhere closes it).
function RxWarn({ label, children }) {
  const [rect, setRect] = useState(null);
  const [pinned, setPinned] = useState(false);
  const ref = useRef(null);
  const boxRef = useRef(null);
  useFloating(boxRef, rect, 6);
  const show = () => setRect(ref.current.firstChild.getBoundingClientRect());
  const close = () => { setRect(null); setPinned(false); };
  const shown = !!rect;
  useEffect(() => {
    if (!shown) return undefined;
    const away = (e) => { if (!ref.current?.contains(e.target)) close(); };
    document.addEventListener('pointerdown', away);
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', away);
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('resize', close);
    };
  }, [shown]);
  return (
    <span className="rx-warn" ref={ref} onMouseEnter={show} onMouseLeave={() => !pinned && close()} onFocus={show}
      onBlur={(e) => { if (!ref.current.contains(e.relatedTarget)) close(); }}
      onKeyDown={(e) => { if (e.key === 'Escape' && shown) { e.stopPropagation(); close(); } }}>
      <button type="button" aria-label={label} aria-expanded={shown} onClick={() => { if (pinned) close(); else { show(); setPinned(true); } }}><Ico n="alert" /></button>
      <span className={`rx-warn-box${shown ? ' show' : ''}`} ref={boxRef} role="status">{shown && children}</span>
    </span>
  );
}

// Everything to know about where the pipelines came from, next to the source: ones read from an old saved copy, and ones the config leaves
// out but earlier runs validated (added to this run, or why they couldn't be).
function RxAdded({ label, origin }) {
  const { added = [], not_added: lost = [], stale = [], unchecked } = origin || {};
  if (!added.length && !lost.length && !stale.length && !unchecked) return null;
  const where = origin.kind === 'streamsets' ? 'config' : 'report file';
  return (
    <RxWarn label={`About the pipelines of ${label}`}>
        {stale.length > 0 && (
          <>
            <p><b>{rxN(stale.length, 'pipeline')} not read from StreamSets.</b> The copy saved in the {label} report file is used, which can be old.</p>
            <ul>{stale.slice(0, 5).map((p) => <li key={p.name}>{p.name}: {p.reason}</li>)}{stale.length > 5 && <li>and {stale.length - 5} more</li>}</ul>
          </>
        )}
        {added.length > 0 && (
          <>
            <p><b>{rxN(added.length, 'pipeline')} added for you.</b> {added.length === 1 ? 'It isn\'t' : 'They aren\'t'} in the {label} {where}, but earlier runs validated {added.length === 1 ? 'it' : 'them'}.</p>
            <ul>{added.map((p) => <li key={p.id}>{p.name}</li>)}</ul>
          </>
        )}
        {lost.length > 0 && (
          <>
            <p><b>{rxN(lost.length, 'pipeline')} from earlier runs left out.</b></p>
            <ul>{lost.map((p) => <li key={p.name}>{p.name}: {p.reason}</li>)}</ul>
          </>
        )}
        {unchecked && <p><b>Couldn't check earlier runs.</b> Pipelines missing from the {label} {where} aren't added.</p>}
    </RxWarn>
  );
}

function RxPane({ label, r, pipe, onRetry }) {
  const engine = engineOf(label);
  const [q, setQ] = useState('');
  const [only, setOnly] = useState('all');   // which tables: all, or one of the kinds below
  const [jump, setJump] = useState(null);
  const listRef = useRef(null);
  const jumpTo = useCallback((key) => { setQ(''); setOnly('all'); setJump({ key }); }, []);
  // another pipeline or filter starts at its top
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [pipe, only]);
  if (r.status === 'loading') return <div className="rx-pane" tabIndex={-1}><RxReading label={label} engine={engine} since={r.since} steps={r.steps} /></div>;
  if (r.status === 'error') {
    return (
      <div className="rx-pane" tabIndex={-1}>
        <div className="rx-fail" role="alert">
          <Ico n="alert" />
          <b>{label} can't run</b>
          <p>{r.error}</p>
          <button type="button" className="btn sm" onClick={(e) => { rxKeepFocus(e); onRetry(); }}><Ico n="refresh" />Review again</button>
        </div>
      </div>
    );
  }
  const { origin } = r.plan;
  const inView = pipe === null ? r.plan.pipelines : r.plan.pipelines.filter((p) => rxPipeKey(p) === pipe);
  const single = inView.length === 1 ? inView[0] : null;
  const s = rxCount(inView);
  const kinds = [
    ['all', 'All', s.tables, () => true], ['bad', 'Not in Snowflake', s.noSf, (t) => t.in_snowflake === false],
    ['warn', `Not in ${engine}`, s.noSrc, (t) => t.in_source === false],
    ['none', 'Not checked', s.unchecked, (t) => t.unchecked], ['info', 'From another database', s.other, (t) => !!t.source_database],
  ].filter(([k, , n]) => k === 'all' || n);
  const kind = kinds.find(([k]) => k === only) || kinds[0];   // the picked kind can be missing in another pipeline
  const ql = q.trim().toLowerCase();
  const narrowed = kind[0] !== 'all' || !!ql;
  const picks = (t) => kind[3](t) && (!ql || `${t.source} ${t.snowflake}`.toLowerCase().includes(ql));
  const groups = inView.map((p) => ({ p, tables: (p.status === 'READY' && p.tables ? p.tables : []).filter(picks) }))
    .filter((g) => g.tables.length || !narrowed);
  const note = single && rxNote(single, label, origin);
  return (
    <div className="rx-pane" tabIndex={-1}>
      <header className="rx-top">
        <div className="rx-top-t">
          <h4>{single ? wrapName(single.pipeline_name) : 'All pipelines'}{note && <RxWarn label={`About ${single.pipeline_name}`}>{note}</RxWarn>}</h4>
          {single?.status === 'READY' ? <RxRoute p={single} engine={engine} /> : <span className="rx-route">{single ? "Can't run" : `${engine} to Snowflake, ${rxN(s.ready, 'pipeline')}${s.failed ? ` and ${fmt(s.failed)} that can't run` : ''}`}</span>}
        </div>
        {s.tables > 0 && (
          <label className="rx-q">
            <Ico n="search" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tables" aria-label="Search tables" autoComplete="off" spellCheck={false} />
            {q && <button type="button" className="clr" onClick={(e) => { rxKeepFocus(e); setQ(''); }} aria-label="Clear search"><Ico n="x" /></button>}
          </label>
        )}
      </header>
      {s.tables > 0 && (
        <div className="rx-tabs" role="group" aria-label="Show">
          {kinds.map(([k, text, n]) => (
            <button type="button" key={k} className={`${k}${kind[0] === k ? ' on' : ''}`} aria-pressed={kind[0] === k} onClick={() => setOnly(k)}>
              {k !== 'all' && <i />}{text}<b>{fmt(n)}</b>
            </button>
          ))}
          {!s.missing && !s.unchecked && <span className="rx-fine"><Ico n="check" />Every table is on both sides</span>}
        </div>
      )}
      {s.tables > 0 && <RxMap pipelines={inView.filter((p) => p.status === 'READY')} engine={engine} picks={picks} onJump={jumpTo} />}
      <div className="rx-list" ref={listRef}>
        {s.tables > 0 && <div className="rx-cols" aria-hidden="true"><span>#</span><span>{engine} table</span><span /><span>Snowflake table</span><span>Status</span></div>}
        {groups.map(({ p, tables }) => (
          <RxGroup key={rxPipeKey(p)} p={p} engine={engine} tables={tables} titled={!single} jump={jump} note={rxNote(p, label, origin)} />
        ))}
        {!groups.length && (
          <div className="rx-none">No table matches{ql ? ` "${q.trim()}"` : ''}{kind[0] !== 'all' ? ` in "${kind[1]}"` : ''}.
            <button type="button" className="btn sm" onClick={(e) => { rxKeepFocus(e); setQ(''); setOnly('all'); }}>Show all tables</button></div>
        )}
      </div>
    </div>
  );
}

function colStats(c) {
  return {
    od: c.source_stats?.distinct_count ?? 0,
    sd: c.snowflake_stats?.distinct_count ?? c.snowflake_distinct_count ?? 0,
    on: c.source_stats?.null_count ?? 0,
    sn: c.snowflake_stats?.null_count ?? c.snowflake_null_count ?? 0,
  };
}

// Strip Snowflake error codes / uuids so toast text stays readable
function cleanIssue(s = '') {
  const c = s
    .replace(/\d{6}\s*\(\w+\):\s*/g, '')
    .replace(/[a-f0-9]{8}-[a-f0-9-]{27}:\s*/gi, '')
    .replace(/^validation error:\s*/i, '')
    .trim();
  return c.length > 90 ? c.slice(0, 90).trimEnd() + '…' : c;
}

// ERROR / TIMEOUT / FAULTY / NOT FOUND rows carry their reason in `error`, not validation_issues
// TABLE_NOT_FOUND only comes from the Snowflake existence check; the Oracle side was read fine
const sfPath = (t) => [t.target_database, t.target_schema, t.snowflake_table].filter((v) => v && v !== 'Unknown').join('.');
// where the source table lives: database.schema, like Snowflake's. A name is shown once when both are the same
// (MariaDB: database = schema); a source whose database and schema differ shows both.
const srcWhere = (t) => [...new Set([t.source_database, t.source_schema])].filter((v) => v && v !== 'Unknown').join('.');
const srcPath = (t) => [srcWhere(t), t.table_name].filter(Boolean).join('.');
// Why a table can't be re-validated from here (canRefreshTable's answer), or undefined.
const refreshBlocked = (t, state) => (state === 'unsupported' ? `${t._engine} sources can't be re-validated here`
  : state === 'no-connection' ? `No ${t._engine} connection is configured for ${t.source_db || 'this database'}` : undefined);
const issuesOf = (t) => (t.validation_issues?.length ? t.validation_issues : t.error ? [t.error] : []);

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = `'${s}`; // stop Excel running it as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ─── filters ─────────────────────────────────────────────────────────────────
// Cascading filters. Every list offers only values that still have tables under all the other picks (source and
// Snowflake narrow each other), with how many tables each would show. Within one filter, picks are OR; across
// filters, AND. Column lists wait for a table pick on their side, since every table can have hundreds of columns.
const EMPTY_F = { srcPipe: [], srcDb: [], srcSchema: [], srcTable: [], srcCol: [], tgtDb: [], tgtSchema: [], tgtTable: [], tgtCol: [] };
const F_ORDER = Object.keys(EMPTY_F);
const colsOf = (t) => (t.column_statistics || []).map((c) => c.column_name);
const F_DEFS = {
  srcPipe: { label: 'Pipeline', chip: 'Pipeline', of: (t) => [t.pipeline_name] },
  srcDb: { label: 'Database', chip: 'Source database', of: (t) => [t.source_database] },
  srcSchema: { label: 'Schema', chip: 'Source schema', of: (t) => [t.source_schema] },
  srcTable: { label: 'Table', chip: 'Source table', of: (t) => [t.table_name] },
  srcCol: { label: 'Columns', chip: 'Source column', of: colsOf, needs: 'srcTable' },
  tgtDb: { label: 'Database', chip: 'Snowflake database', of: (t) => [t.target_database] },
  tgtSchema: { label: 'Schema', chip: 'Snowflake schema', of: (t) => [t.target_schema] },
  tgtTable: { label: 'Table', chip: 'Snowflake table', of: (t) => [t.snowflake_table] },
  tgtCol: { label: 'Columns', chip: 'Snowflake column', of: colsOf, needs: 'tgtTable' },
};
const F_SIDES = [['src', ['srcPipe', 'srcDb', 'srcSchema', 'srcTable', 'srcCol']], ['tgt', ['tgtDb', 'tgtSchema', 'tgtTable', 'tgtCol']]];
const realValue = (v) => v != null && v !== '' && v !== 'Unknown';

// does table t pass every filter (but `skip`)?
function passes(t, f, skip) {
  return F_ORDER.every((k) => k === skip || !f[k].length || F_DEFS[k].of(t).some((v) => f[k].includes(v)));
}
// One filter's choices under every other pick and the source picked above the table: [[value, tables], ...]
function optionsFor(key, f, tables, db) {
  const need = F_DEFS[key].needs;
  if (need && !f[need].length) return [];
  const n = new Map();
  tables.forEach((t) => {
    if ((db !== 'all' && t._src !== db) || !passes(t, f, key)) return;
    new Set(F_DEFS[key].of(t)).forEach((v) => { if (realValue(v)) n.set(v, (n.get(v) || 0) + 1); });
  });
  return [...n].sort((x, y) => x[0].localeCompare(y[0]));
}
// Drop picks nothing matches any more (after other picks, a source change or new results). Repeated until
// stable: dropping one pick can free or rule out values in another filter.
function prune(f, tables, db) {
  let next = { ...f };
  for (let round = 0; round < F_ORDER.length; round += 1) {
    let changed = false;
    const fixed = { ...next };
    F_ORDER.forEach((k) => {
      if (!fixed[k].length) return;
      const ok = new Set(optionsFor(k, fixed, tables, db).map(([v]) => v));
      const kept = fixed[k].filter((v) => ok.has(v));
      if (kept.length !== fixed[k].length) { fixed[k] = kept; changed = true; }
    });
    next = fixed;
    if (!changed) break;
  }
  return next;
}

// ─── URL helpers ───
// ?db= as a source name; an older link may name an environment (db=Lift_PROD)
const readDb = (p) => (p.get('db') && p.get('db') !== 'all' ? sourceOf(p.get('db')) : 'all');
const SORT_KEYS = ['table_name', 'snowflake_table', 'status', 'rows', 'drift', 'checked'];
const PAGE_SIZES = [25, 50, 100, 200];
const DRAWER_TABS = ['overview', 'columns', 'quality', 'constraints', 'issues'];
const put = (p, key, v, dflt) => { if (v == null || v === '' || v === dflt) p.delete(key); else p.set(key, String(v)); };
const val = (v, cur) => (typeof v === 'function' ? v(cur) : v);
const readF = (p) => Object.fromEntries(F_ORDER.map((k) => [k, p.getAll(k)]));
const writeF = (p, nf) => F_ORDER.forEach((k) => { p.delete(k); nf[k].forEach((v) => p.append(k, v)); });

// ─── hooks ───────────────────────────────────────────────────────────────────
function useCountUp(value, decimals = 0) {
  const [shown, setShown] = useState(0);
  const from = useRef(0);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    let raf;
    const tick = (now) => {
      // a frame's timestamp can be a little before the effect ran: never step backwards (a "-0" flash)
      const p = Math.max(0, Math.min(1, (now - start) / 700));
      const v = a + (value - a) * (1 - Math.pow(1 - p, 3));
      from.current = v;
      setShown(v);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return decimals ? shown.toFixed(decimals) : Math.round(shown).toLocaleString('en-US');
}

// true one frame after mount, so bars/rings animate in from zero
function useMounted() {
  const [m, setM] = useState(false);
  useEffect(() => {
    const r = requestAnimationFrame(() => setM(true));
    return () => cancelAnimationFrame(r);
  }, []);
  return m;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Hero: orb + source → Snowflake flow
// ═══════════════════════════════════════════════════════════════════════════════
function Orb({ counts, total, pct, loading, failed }) {
  const mounted = useMounted();
  const shown = useCountUp(pct, 1);
  const C = 2 * Math.PI * 103;
  let off = 0;
  const segs = SPECTRUM.map((k) => {
    const len = mounted && total ? (counts[k] / total) * C : 0;
    const seg = { k, len, at: off };
    off += len;
    return seg;
  });
  const glow = pct >= 90 ? 'rgba(50,135,20,.22)' : pct >= 80 ? 'rgba(240,90,18,.2)' : 'rgba(235,23,0,.22)';
  return (
    <div className="orb" style={{ '--orb-glow': glow }}>
      <div className="halo" />
      <div className="glass" />
      <svg className="orb-ring" viewBox="0 0 230 230">
        <circle className="track" cx="115" cy="115" r="103" />
        {segs.map((s) => (
          <circle key={s.k} className="seg" cx="115" cy="115" r="103"
            style={{ stroke: COLOR[s.k], strokeDasharray: `${Math.max(0, s.len - (s.len > 6 ? 4 : 0))} ${C}`, strokeDashoffset: -s.at }} />
        ))}
      </svg>
      <div className="center">
        {failed ? <div className="pct">–<small>%</small></div>
          : loading ? <div className="pct sk-pulse">–<small>%</small></div> : <div className="pct">{shown}<small>%</small></div>}
        <div className="sub">{failed ? 'no data' : loading ? 'loading' : 'in sync'}</div>
        {total > 0 && (
          <div className={`delta ${counts.PASSED === total ? 'up' : 'down'}`}>
            {counts.PASSED === total ? 'All passing' : `${fmt(total - counts.PASSED)} need${total - counts.PASSED === 1 ? 's' : ''} attention`}
          </div>
        )}
      </div>
    </div>
  );
}

function FlowZone({ sources, health, srcCounts, activeDb, onPickDb, sfSub, children }) {
  const zoneRef = useRef(null);
  const canvasRef = useRef(null);
  const sfRef = useRef(null);
  const nodeRefs = useRef({});
  const healthRef = useRef(health);
  healthRef.current = health;

  useEffect(() => {
    const zone = zoneRef.current;
    const cv = canvasRef.current;
    if (!zone || !cv) return undefined;
    const ctx = cv.getContext('2d');
    // No 2D canvas (blocked by a browser policy, or none left): the flow is decoration,
    // so the cards and the orb show without it, with the CSS glow and halo.
    if (!ctx) return undefined;
    let W = 0, H = 0, lanes = [], raf = 0, onScreen = true, last = 0;
    const parts = [], bursts = [];

    // Each travelling dot is a crisp solid core, drawn as a vector circle so it's
    // sharp at any screen density, over a faint glow. The glow is a small cached
    // sprite (a radial gradient per dot per frame is what kills CPU-only
    // machines), made at the screen's density and only ever drawn smaller than
    // it was made, so it never blurs from being stretched.
    const GLOW = 2.6;           // glow radius, as a multiple of the core's
    const GLOW_MAX = 4.5 * GLOW; // largest glow drawn (the halo's dot), in CSS px
    const COLORS = { bad: '235,23,0', src: '47,138,20', sf: '15,104,178' };
    const SPR = {};
    let sprDpr = 0;
    const buildSprites = (d) => {
      if (d === sprDpr) return;
      sprDpr = d;
      const size = Math.ceil(GLOW_MAX * 2 * d);
      const R = size / 2;
      Object.entries(COLORS).forEach(([k, col]) => {
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const g = c.getContext('2d');
        if (!g) return;
        const gr = g.createRadialGradient(R, R, R / GLOW, R, R, R);
        gr.addColorStop(0, `rgba(${col},.26)`); gr.addColorStop(1, `rgba(${col},0)`);
        g.fillStyle = gr; g.fillRect(0, 0, size, size);
        SPR[k] = c;
      });
    };
    const dot = (k, x, y, r) => {
      const g = r * GLOW;
      if (SPR[k]) ctx.drawImage(SPR[k], x - g, y - g, g * 2, g * 2);
      ctx.fillStyle = `rgb(${COLORS[k]})`;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.fill();
    };

    // The orb's breathing glow and its slow dashed halo used to be CSS layers.
    // With no GPU every one of those is re-composited on the CPU each frame, on
    // top of this canvas that is redrawn anyway, so they're drawn here instead.
    // Same look, same timing. The glow is a cached sprite, rebuilt only when
    // its colour changes.
    let orbC = null, glowKey = '', glowSpr = null, glowAt = 0, dpr = 1, drawnNow = true;
    const glowSprite = (col) => {
      const R = 145; // CSS: inset -30px around the 230px orb
      const c = document.createElement('canvas');
      c.width = c.height = Math.ceil(R * 2 * dpr);
      const g = c.getContext('2d');
      g.scale(dpr, dpr);
      // radial-gradient(circle, glow, transparent 65%) sizes to the far corner: R * sqrt 2
      const gr = g.createRadialGradient(R, R, 0, R, R, R * Math.SQRT2 * 0.65);
      gr.addColorStop(0, col); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(R, R, R, 0, 7); g.fill();
      return c;
    };
    const readGlow = (time) => {
      if (time - glowAt < 500 && glowSpr) return;
      glowAt = time;
      const orb = zone.querySelector('.orb');
      const col = orb ? getComputedStyle(orb).getPropertyValue('--orb-glow').trim() || 'rgba(50,135,20,.22)' : '';
      const key = `${col}@${dpr}`;
      if (key !== glowKey) { glowKey = key; glowSpr = col ? glowSprite(col) : null; }
    };
    const drawOrb = (time) => {
      if (!orbC) return;
      const still = reducedMotion();
      readGlow(time);
      // breathe: 4s ease-in-out, scale 1 -> 1.08 and opacity 1 -> .7 at the midpoint
      const ph = still ? 0 : (time % 4000) / 4000;
      const k = (1 - Math.cos(ph * 2 * Math.PI)) / 2;
      if (glowSpr) {
        const R = 145 * (1 + 0.08 * k);
        ctx.globalAlpha = 1 - 0.3 * k;
        ctx.drawImage(glowSpr, orbC.x - R, orbC.y - R, R * 2, R * 2);
        ctx.globalAlpha = 1;
      }
      // halo: 1.5px dashed ring 12px outside the orb, one turn every 40s, red dot riding on it
      const a = still ? 0 : ((time % 40000) / 40000) * 2 * Math.PI;
      const hr = orbC.w / 2 + 12 - 0.75;
      ctx.save();
      ctx.translate(orbC.x, orbC.y); ctx.rotate(a);
      ctx.strokeStyle = 'rgba(42,38,36,.14)'; ctx.lineWidth = 1.5; ctx.setLineDash([4.5, 4.5]);
      ctx.beginPath(); ctx.arc(0, 0, hr, 0, 2 * Math.PI); ctx.stroke(); ctx.setLineDash([]);
      dot('bad', 0, -hr - 0.5, 4.5);
      ctx.restore();
    };

    const measure = () => {
      const box = zone.getBoundingClientRect();
      // The screen's own pixel density, so one canvas pixel is one screen pixel.
      dpr = Math.min(window.devicePixelRatio || 1, 3);
      buildSprites(dpr);
      W = box.width; H = box.height;
      // The zone's edges rarely fall on whole screen pixels (fractional layout widths,
      // 125%/150% scaling). A canvas stretched over that is resampled as a whole, which
      // softens every dot and line on it. So the canvas covers whole screen pixels
      // inside the zone, is exactly as big as its pixel buffer, and the drawing is
      // shifted back by the same fraction.
      const x0 = Math.ceil(box.left * dpr), y0 = Math.ceil(box.top * dpr);
      const bw = Math.max(1, Math.floor(box.right * dpr) - x0), bh = Math.max(1, Math.floor(box.bottom * dpr) - y0);
      const dx = x0 / dpr - box.left, dy = y0 / dpr - box.top;
      cv.width = bw; cv.height = bh;
      Object.assign(cv.style, { left: `${dx}px`, top: `${dy}px`, width: `${bw / dpr}px`, height: `${bh / dpr}px` });
      ctx.setTransform(dpr, 0, 0, dpr, -x0 + box.left * dpr, -y0 + box.top * dpr);
      glowKey = '';
      // small screens hide the canvas; the CSS glow and halo take over there
      const drawn = getComputedStyle(cv).display !== 'none' && W > 0;
      // a data attribute, not a class: React rewrites className on every render
      if (drawn) zone.dataset.cv = ''; else delete zone.dataset.cv;
      drawnNow = drawn;
      if (!drawn) { orbC = null; lanes = []; return; }
      const rel = (el) => { const r = el.getBoundingClientRect(); return { l: r.left - box.left, r: r.right - box.left, cy: r.top - box.top + r.height / 2 }; };
      const orb = zone.querySelector('.orb');
      if (!orb || !sfRef.current) return;
      const ob = orb.getBoundingClientRect();
      const oc = { x: ob.left - box.left + ob.width / 2, y: ob.top - box.top + ob.height / 2, r: ob.width / 2 - 14 };
      orbC = { x: oc.x, y: oc.y, w: orb.offsetWidth };
      const ringR = (ob.width / 2) * (109 / 115); // the ring's outer edge (r 103 + half its 12px stroke, in a 230 box)
      const sf = rel(sfRef.current);
      const n = sources.length;
      lanes = sources.map((src, i) => {
        const el = nodeRefs.current[src];
        if (!el) return null;
        const a = rel(el);
        const spread = n > 1 ? (i / (n - 1) - 0.5) * 1.1 : 0; // fan into the orb
        // end on the ring's outer edge, not under the orb where it would show at the ring's edges
        const dy = ringR * spread;
        return { db: src, a: [a.r, a.cy], b: [oc.x - Math.sqrt(ringR * ringR - dy * dy), oc.y + dy] };
      }).filter(Boolean);
      lanes.push({ db: null, a: [oc.x + ringR, oc.y], b: [sf.l, sf.cy] });
    };

    // cubic with both control points at the horizontal midpoint
    const at = (l, t) => {
      const [ax, ay] = l.a, [bx, by] = l.b, mx = (ax + bx) / 2, u = 1 - t;
      return [
        u * u * u * ax + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * bx,
        u * u * u * ay + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * by,
      ];
    };

    // Frame governor. If the machine keeps missing 60fps (a Cloud PC with no
    // GPU, say), draw a steady 30 instead: even frames read smoother than
    // uneven ones, and every skipped frame is a whole canvas the CPU doesn't
    // have to composite. The first seconds (mount, fonts) aren't judged.
    const gov = { from: performance.now() + 2500, n: 0, sum: 0, cap: 0, prev: 0 };
    const govern = (time) => {
      if (gov.cap || time < gov.from) { gov.prev = time; return; }
      if (gov.prev) { gov.sum += Math.min(100, time - gov.prev); gov.n += 1; }
      gov.prev = time;
      if (gov.n >= 60) {
        if (gov.sum / gov.n > 21) gov.cap = 1000 / 30 - 2;
        gov.n = 0; gov.sum = 0;
      }
    };

    const tick = (time = 0) => {
      govern(time);
      if (gov.cap && last && time - last < gov.cap) { raf = requestAnimationFrame(tick); return; }
      // frame-rate independent: 1 = one 60fps frame
      const dt = last ? Math.min(3, (time - last) / 16.67) : 1;
      last = time;
      ctx.clearRect(0, 0, W, H);
      lanes.forEach((l) => {
        const [ax, ay] = l.a, [bx, by] = l.b, mx = (ax + bx) / 2;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.bezierCurveTo(mx, ay, mx, by, bx, by);
        ctx.strokeStyle = 'rgba(42,38,36,.08)'; ctx.lineWidth = 6; ctx.setLineDash([]); ctx.stroke();
        ctx.strokeStyle = l.db ? 'rgba(42,38,36,.18)' : 'rgba(15,104,178,.35)'; ctx.lineWidth = 1.5;
        ctx.setLineDash([2, 7]); ctx.lineDashOffset = -time / 40; ctx.stroke();
      });
      ctx.setLineDash([]);
      lanes.forEach((l) => {
        if (parts.length < 70 && Math.random() < (l.db ? 0.09 : 0.12) * dt) {
          // a particle turns red in proportion to how unhealthy its source is
          const bad = l.db && Math.random() > (healthRef.current[l.db] ?? 1);
          parts.push({ l, t: 0, v: 0.006 + Math.random() * 0.006, bad, size: 1.6 + Math.random() * 1.8 });
        }
      });
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        p.t += p.v * dt;
        if (p.t >= 1) {
          if (p.bad) bursts.push({ x: p.l.b[0], y: p.l.b[1], r: 2, a: 0.8 });
          parts.splice(i, 1);
          continue;
        }
        const [x, y] = at(p.l, p.t);
        dot(p.bad ? 'bad' : p.l.db ? 'src' : 'sf', x, y, p.size);
      }
      ctx.lineWidth = 1.5;
      for (let i = bursts.length - 1; i >= 0; i--) {
        const b = bursts[i];
        b.r += 0.9 * dt; b.a -= 0.025 * dt;
        if (b.a <= 0) { bursts.splice(i, 1); continue; }
        ctx.strokeStyle = `rgba(235,23,0,${b.a})`;
        ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, 7); ctx.stroke();
      }
      drawOrb(time);
      raf = drawnNow && onScreen && !document.hidden ? requestAnimationFrame(tick) : 0;
    };

    const ro = new ResizeObserver(() => { measure(); wake(); });
    ro.observe(zone);
    measure();
    // Scrolling moves the zone by fractions of a screen pixel at 125%/150%: line the
    // canvas up again once the scroll settles.
    const scroller = zone.closest('.scroll');
    let settle = 0;
    const onScroll = () => { clearTimeout(settle); settle = setTimeout(() => { if (onScreen) measure(); }, 150); };
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    // only animate while the hero is on screen and the tab is visible
    const wake = () => { if (!raf && drawnNow && onScreen && !document.hidden) { last = 0; raf = requestAnimationFrame(tick); } };
    const io = new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; wake(); });
    io.observe(zone);
    document.addEventListener('visibilitychange', wake);
    wake();
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); clearTimeout(settle);
      scroller?.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [sources.join('|')]); // eslint-disable-line react-hooks/exhaustive-deps

  const n = sources.length;
  return (
    <div className={`flowzone${activeDb !== 'all' && sources.includes(activeDb) ? ' picking' : ''}`} ref={zoneRef}>
      <canvas ref={canvasRef} />
      {sources.map((src, i) => {
        const p = health[src] ?? 1;
        const tone = p >= 0.9 ? ['var(--green-ink)', 'var(--green-soft)'] : p >= 0.8 ? ['var(--orange-ink)', 'var(--orange-soft)'] : ['var(--red-ink)', 'var(--red-soft)'];
        const top = n === 1 ? 50 : 18 + (64 * i) / (n - 1);
        return (
          <button key={src} type="button" ref={(el) => { nodeRefs.current[src] = el; }}
            className={`node${activeDb === src ? ' active' : ''}`}
            style={{ left: 0, top: `${top}%`, transform: 'translateY(-50%)' }}
            onClick={() => onPickDb(activeDb === src ? 'all' : src)}
            aria-pressed={activeDb === src}
            data-tip={activeDb === src ? 'Showing only this source. Click to show all' : `Show only ${src}`}>
            <SrcIco src={src} />
            <div><b>{src}</b><small>{engineOf(src)} · {fmt(srcCounts[src] || 0)} table{srcCounts[src] === 1 ? '' : 's'}</small></div>
            <span className="npct" style={{ color: tone[0], background: tone[1] }}>{srcCounts[src] ? `${Math.round(p * 100)}%` : '-'}</span>
            {activeDb === src && <span className="npick" aria-hidden="true"><Ico n="check" /></span>}
          </button>
        );
      })}
      {children}
      <div className="node" ref={sfRef} style={{ right: 0, top: '50%', transform: 'translateY(-50%)' }}>
        <span className="db sf"><Ico n="sf" /></span>
        <div><b>Snowflake</b><small>{sfSub}</small></div>
      </div>
    </div>
  );
}

function Tile({ def, n, total, active, onClick, loading, failed }) {
  const shown = useCountUp(n);
  const mounted = useMounted();
  const share = total ? (n / total) * 100 : 0;
  return (
    <button type="button" className={`tile reveal${active ? ' active' : ''}${n === 0 && def.k !== 'ALL' ? ' zero' : ''}`}
      data-k={def.k} onClick={onClick} aria-pressed={active}>
      <div className="top"><span className="ico"><Ico n={def.ic} /></span><span className="name">{def.name}</span></div>
      <div className="row">
        {loading ? <span className="sk sk-num" /> : <div className="num">{failed ? '–' : shown}</div>}
        {def.k !== 'ALL' && <div className="bar"><i style={{ width: mounted ? `${share}%` : 0 }} /></div>}
      </div>
      <div className="share">{loading ? <span className="sk" style={{ width: 70, height: 8 }} /> : failed ? 'no results' : def.k === 'ALL' ? 'click any tile to filter' : `${share.toFixed(1)}% of tables`}</div>
    </button>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Filter dropdown
// ═══════════════════════════════════════════════════════════════════════════════
// options: [[value, tables], ...], each value with how many tables it would show
function MultiSelect({ id, label, options, selected, onChange, disabled, blockedText, open, setOpen }) {
  const [q, setQ] = useState('');
  const inputRef = useRef(null);
  useEffect(() => {
    if (open) { setQ(''); setTimeout(() => inputRef.current?.focus(), 20); }
  }, [open]);
  const values = options.map(([o]) => o);
  const shown = q ? options.filter(([o]) => o.toLowerCase().includes(q.toLowerCase())) : options;
  const all = values.length > 0 && values.every((o) => selected.includes(o));
  return (
    <div className={`ms${open ? ' open' : ''}`}>
      <label>{label}</label>
      <button type="button" className="ms-btn" disabled={disabled} onClick={() => setOpen(open ? null : id)} aria-expanded={open}>
        <span>
          {disabled ? <span className="ph">{blockedText}</span>
            : !selected.length ? <span className="ph">Any {label.toLowerCase()}</span>
              : selected.length === 1 ? selected[0] : <span className="cnt">{selected.length} selected</span>}
        </span>
        <Ico n="down" />
      </button>
      {open && !disabled && (
        <div className="ms-pop">
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Filter ${label.toLowerCase()}…`} autoComplete="off" spellCheck={false} />
          {options.length > 1 && (
            <button type="button" className="ms-all" onClick={() => onChange(all ? [] : values)}>{all ? '− Deselect all' : '+ Select all'}</button>
          )}
          <div className="ms-list">
            {shown.length ? shown.map(([o, n]) => {
              const on = selected.includes(o);
              return (
                <button type="button" key={o} className={`ms-opt${on ? ' on' : ''}`} aria-pressed={on}
                  onClick={() => onChange(on ? selected.filter((x) => x !== o) : [...selected, o])}>
                  <Tick on={on} /><span className="ms-v">{o}</span><span className="ms-n" data-tip={`${n} table${n === 1 ? '' : 's'}`}>{fmt(n)}</span>
                </button>
              );
            }) : <div className="ms-empty">{options.length ? 'Nothing matches' : 'Nothing left under the other picks'}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Column details (shown when a column filter is active)
// ═══════════════════════════════════════════════════════════════════════════════
function ColumnDetails({ tables, columns }) {
  const [sort, setSort] = useState({ key: 'column_name', dir: 'asc' });
  const stats = useMemo(() => {
    const out = {};
    tables.forEach((t) => (t.column_statistics || []).forEach((c) => {
      if (!columns.includes(c.column_name)) return;
      const s = out[c.column_name] ||= { column_name: c.column_name, occurrences: 0, src: new Set(), tgt: new Set(), od: 0, sd: 0, on: 0, sn: 0 };
      const v = colStats(c);
      s.occurrences++;
      if (c.source_type) s.src.add(c.source_type);
      if (c.snowflake_type) s.tgt.add(c.snowflake_type);
      s.od += v.od; s.sd += v.sd; s.on += v.on; s.sn += v.sn;
    }));
    const m = sort.dir === 'asc' ? 1 : -1;
    return Object.values(out).sort((a, b) => (a[sort.key] < b[sort.key] ? -m : a[sort.key] > b[sort.key] ? m : 0));
  }, [tables, columns, sort]);

  const head = (label, key, right) => (
    <th className={`sort${sort.key === key ? ' sorted' : ''}${right ? ' r' : ''}`}
      onClick={() => setSort((p) => ({ key, dir: p.key === key && p.dir === 'asc' ? 'desc' : 'asc' }))}>
      {label}{sort.key === key && <> <Arrow dir={sort.dir === 'asc' ? 'asc' : 'desc'} /></>}
    </th>
  );

  return (
    <section className="card reveal" style={{ '--d': '100ms', marginBottom: 16 }}>
      <div className="coldetail-head">
        <Ico n="grid" /><h3>Column details · {stats.length} column{stats.length === 1 ? '' : 's'}</h3>
      </div>
      {stats.length === 0 ? (
        <div className="empty" style={{ padding: 32 }}><p>The selected columns aren&apos;t in any table in the current view.</p></div>
      ) : (
        <div className="table-wrap" style={{ padding: '4px 8px 8px' }}>
          <table className="mini">
            <thead><tr>
              {head('Column', 'column_name')}<th>Source type</th><th>Target type</th>
              {head('Src distinct', 'od', 1)}{head('Tgt distinct', 'sd', 1)}{head('Src nulls', 'on', 1)}{head('Tgt nulls', 'sn', 1)}{head('In tables', 'occurrences', 1)}
            </tr></thead>
            <tbody>
              {stats.map((s) => (
                <tr key={s.column_name}>
                  <td><b>{s.column_name}</b></td>
                  <td className="t">{[...s.src].join(', ') || '-'}</td>
                  <td className="t">{[...s.tgt].join(', ') || '-'}</td>
                  <td className={`r mono${s.od !== s.sd ? ' bad-t' : ''}`}><Num v={s.od} /></td>
                  <td className={`r mono${s.od !== s.sd ? ' bad-t' : ''}`}><Num v={s.sd} /></td>
                  <td className={`r mono${s.on !== s.sn ? ' bad-t' : ''}`}><Num v={s.on} /></td>
                  <td className={`r mono${s.on !== s.sn ? ' bad-t' : ''}`}><Num v={s.sn} /></td>
                  <td className="r"><span className="status NONE" style={{ height: 20 }}>{s.occurrences}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Detail drawer
// ═══════════════════════════════════════════════════════════════════════════════
function CompareBars({ a, b, aLabel = 'Oracle', bLabel = 'Snowflake', ok }) {
  const mounted = useMounted();
  const max = Math.max(a || 0, b || 0, 1);
  return (
    <>
      <div className="cbar"><span className="lbl">{aLabel}</span><span className="track"><i style={{ width: mounted ? `${((a || 0) / max) * 100}%` : 0, background: 'var(--blue)' }} /></span><span className="val"><Num v={a} /></span></div>
      <div className="cbar"><span className="lbl">{bLabel}</span><span className="track"><i style={{ width: mounted ? `${((b || 0) / max) * 100}%` : 0, background: ok ? 'var(--green)' : 'var(--red)' }} /></span><span className="val"><Num v={b} /></span></div>
    </>
  );
}

function constraintVerdict(ca) {
  const vals = Object.values(ca?.summary || {});
  if (!vals.length) return null;
  if (vals.includes('MISMATCH') || vals.includes('VALIDATION_FAILED')) return 'bad';
  if (vals.includes('DEFINITION_MISMATCH')) return 'warn';
  return 'ok';
}

function Drawer({ t, tab, setTab, busy, canRefresh, onClose, onRevalidate, onCopy }) {
  const [warnOpen, setWarnOpen] = useState(false);
  const tabsRef = useRef(null);
  const [ink, setInk] = useState({ left: 0, width: 0 });

  useEffect(() => { setWarnOpen(false); }, [t?._key]);
  useEffect(() => {
    const on = tabsRef.current?.querySelector('button.on');
    if (on) setInk({ left: on.offsetLeft, width: on.offsetWidth });
  }, [tab, t?._key]);

  if (!t) return null;
  const stats = t.column_statistics || [];
  const colBad = stats.filter((c) => { const v = colStats(c); return v.od !== v.sd || v.on !== v.sn; }).length;
  const issues = issuesOf(t);
  const ca = t.constraint_analysis;
  const dq = t.data_quality;
  const an = t.column_analysis || {};
  const tabs = [
    ['overview', 'Overview'],
    ['columns', 'Columns', stats.length, colBad],
    ['quality', 'Quality'],
    ['constraints', 'Constraints'],
    ['issues', 'Issues', issues.length, issues.length],
  ];

  let pane;
  if (tab === 'overview') {
    const verdict = constraintVerdict(ca);
    const nn = ca?.validation_results?.not_null_constraints;
    const checks = [
      t.status === 'TABLE_NOT_FOUND' && ['Source table', 'ok', '', <>Found in {t._engine} · {t._src}{srcPath(t) && <> · <span className="mono">{srcPath(t)}</span></>}</>],
      t.status === 'TABLE_NOT_FOUND' && ['Snowflake table', 'bad', '', <>Not found in <span className="mono">{sfPath(t) || 'Snowflake'}</span></>],
      t._hasRows && ['Row count', t._match ? 'ok' : 'bad', <><Num v={t._rs} /> → <Num v={t._rt} /></>, t._match ? 'Identical row counts' : <><Num v={Math.abs(t._rs - t._rt)} /> row difference</>],
      dq && ['Null counts', dq.null_match ? 'ok' : 'bad', <><Num v={dq.source_nulls} /> → <Num v={dq.snowflake_nulls} /></>, dq.null_match ? 'Nulls match' : 'Null counts differ'],
      dq && ['Duplicates', dq.duplicate_match ? 'ok' : 'bad', <><Num v={dq.source_duplicates} /> → <Num v={dq.snowflake_duplicates} /></>, dq.duplicate_match ? 'No duplicate drift' : 'Duplicate counts differ'],
      t.column_analysis && ['Schema', an.source_only_columns?.length ? 'warn' : 'ok', `${an.source_columns ?? 0} → ${an.snowflake_columns ?? 0} cols`,
        an.source_only_columns?.length ? `${an.source_only_columns.length} source column(s) missing in Snowflake` : 'All source columns present'],
      verdict && ['Constraints', verdict, '', verdict === 'ok' ? 'Keys and constraints line up' : verdict === 'warn' ? 'Definitions differ' : 'Constraint mismatch'],
      nn?.status && nn.status !== 'UNKNOWN' && (nn.status === 'VALIDATION_FAILED' ? ['NOT NULL', 'bad', '', 'Nulls found in NOT NULL columns']
        : nn.status === 'DEFINITION_MISMATCH' ? ['NOT NULL', 'warn', '', 'NOT NULL definitions differ']
          : nn.status === 'NONE' ? ['NOT NULL', 'ok', '', 'No NOT NULL columns to check']
            : ['NOT NULL', 'ok', '', 'No nulls in NOT NULL columns']),
    ].filter(Boolean);
    pane = (
      <>
        <div className="kpis">
          <div className="card kpi"><div className="k">Source rows</div><div className="v">{t._hasRows ? <Num v={t._rs} /> : '-'}</div><div className="d muted">{t._engine} · {t._src}</div></div>
          <div className="card kpi"><div className="k">Snowflake rows</div><div className="v">{t._hasRows ? <Num v={t._rt} /> : '-'}</div>
            {t._hasRows
              ? <div className={`d ${t._match ? 'ok-t' : 'bad-t'}`}>{t._match ? '✓ exact match' : <>{t._rs > t._rt ? '−' : '+'}<Num v={Math.abs(t._rs - t._rt)} /> rows</>}</div>
              : <div className="d muted">not measured</div>}</div>
          <div className="card kpi"><div className="k">Columns in common</div><div className="v">{an.common_columns ?? '-'}</div>
            <div className={`d ${colBad ? 'bad-t' : 'muted'}`}>{colBad ? `${colBad} column${colBad > 1 ? 's' : ''} drifting` : `${stats.length} profiled`}</div></div>
        </div>
        <div className="gap" />
        {t._hasRows && (
          <><div className="card compare">
            <h4>Row count comparison<span className="sp" /><Status s={t._match ? 'MATCH' : 'MISMATCH'} /></h4>
            <CompareBars a={t._rs} b={t._rt} aLabel={t._engine} ok={t._match} />
          </div>
          <div className="gap" /></>
        )}
        <div className="checks-list">
          {checks.map(([name, tone, nums, sub]) => (
            <div className="check-row" key={name}>
              <span className={`ic ${tone}`}><Ico n={tone === 'ok' ? 'check' : tone === 'warn' ? 'alert' : 'x'} /></span>
              <div className="tx"><b>{name}</b><span>{sub}</span></div>
              {nums && <div className="nums mono">{nums}</div>}
            </div>
          ))}
        </div>
      </>
    );
  } else if (tab === 'columns') {
    const sorted = [...stats].sort((a, b) => {
      const x = colStats(a), y = colStats(b);
      return (y.od !== y.sd || y.on !== y.sn) - (x.od !== x.sd || x.on !== x.sn); // drifting first
    });
    pane = (
      <>
        <div className="kpis">
          <div className="card kpi"><div className="k">Source columns</div><div className="v">{an.source_columns ?? 0}</div></div>
          <div className="card kpi"><div className="k">Snowflake columns</div><div className="v">{an.snowflake_columns ?? 0}</div></div>
          <div className="card kpi"><div className="k">In common</div><div className="v ok-t">{an.common_columns ?? 0}</div></div>
        </div>
        <div className="gap" />
        {sorted.length > 0 && (
          <div className="card blk" style={{ padding: '6px 6px 2px', overflowX: 'auto' }}>
            <table className="mini">
              <thead><tr><th>Column</th><th>{t._engine} → Snowflake</th><th className="r">Distinct</th><th className="r">Nulls</th><th /></tr></thead>
              <tbody>
                {sorted.map((c, i) => {
                  const v = colStats(c);
                  const dOk = v.od === v.sd, nOk = v.on === v.sn;
                  return (
                    <tr key={`${c.column_name}-${i}`}>
                      <td><b>{c.column_name}</b></td>
                      <td className="t">{c.source_type || '-'} → {c.snowflake_type || '-'}</td>
                      <td className={`r mono${dOk ? '' : ' bad-t'}`}><Num v={v.od} />{!dOk && <> → <Num v={v.sd} /></>}</td>
                      <td className={`r mono${nOk ? '' : ' bad-t'}`}><Num v={v.on} />{!nOk && <> → <Num v={v.sn} /></>}</td>
                      <td className="r">{dOk && nOk ? <span className="ok-t"><Ico n="check" style={{ width: 14, height: 14 }} /></span>
                        : c.expected ? <span className="muted" data-tip={`Expected: ${c.expected}`}><Ico n="check" style={{ width: 14, height: 14 }} /></span>
                          : <span className="bad-t"><Ico n="alert" style={{ width: 14, height: 14 }} /></span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {an.source_only_columns?.length > 0 && (
          <><div className="gap" /><div className="card blk"><h4><span className="warn-t"><Ico n="alert" /></span>Only in {t._engine} ({an.source_only_columns.length})</h4>
            <div className="tagcloud">{an.source_only_columns.map((c) => <span key={c} className="tag o">{c}</span>)}</div></div></>
        )}
        {an.snowflake_only_columns?.length > 0 && (
          <><div className="gap" /><div className="card blk"><h4><span style={{ color: 'var(--blue)' }}><Ico n="db" /></span>Only in Snowflake ({an.snowflake_only_columns.length})</h4>
            <div className="tagcloud">{an.snowflake_only_columns.map((c) => <span key={c} className="tag b">{c}</span>)}</div></div></>
        )}
      </>
    );
  } else if (tab === 'quality') {
    pane = dq ? (
      <>
        <div className="card compare">
          <h4>Null count analysis<span className="sp" /><Status s={dq.null_match ? 'MATCH' : 'MISMATCH'} /></h4>
          <CompareBars a={dq.source_nulls} b={dq.snowflake_nulls} aLabel={t._engine} ok={dq.null_match} />
        </div>
        <div className="gap" />
        <div className="card compare">
          <h4>Duplicate count analysis<span className="sp" /><Status s={dq.duplicate_match ? 'MATCH' : 'MISMATCH'} /></h4>
          <CompareBars a={dq.source_duplicates} b={dq.snowflake_duplicates} aLabel={t._engine} ok={dq.duplicate_match} />
        </div>
      </>
    ) : (
      <div className="card allgood grey"><div className="art"><Ico n="grid" /></div><h3>No quality data</h3><p>This table has no null or duplicate analysis.</p></div>
    );
  } else if (tab === 'constraints') {
    const det = ca?.constraint_details;
    const nn = ca?.validation_results?.not_null_constraints;
    // scripts write this as { "Primary Keys mismatch": "Source=1, Snowflake=0" }
    const rawWarns = ca?.constraint_warnings;
    const warns = Array.isArray(rawWarns) ? rawWarns : Object.entries(rawWarns || {}).map(([k, v]) => `${k}: ${v}`);
    pane = !ca ? (
      <div className="card allgood grey"><div className="art"><Ico n="shield" /></div><h3>No constraint analysis</h3><p>Nothing was captured for this table.</p></div>
    ) : (
      <>
        {ca.summary && (
          <div className="kpis four">
            {Object.entries(ca.summary).map(([k, v]) => (
              <div className="card kpi" key={k}><div className="k">{k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}</div><div style={{ marginTop: 8 }}><Status s={v} /></div></div>
            ))}
          </div>
        )}
        {det && (
          <><div className="gap" /><div className="kpis two">
            {[[t._engine, 'var(--blue)', det.source], ['Snowflake', 'var(--red)', det.snowflake]].map(([name, c, d = {}]) => (
              <div className="card blk" key={name}>
                <h4><span style={{ color: c }}><Ico n="db" /></span>{name}</h4>
                <div className="lbl2">Primary key</div>
                <div className="tagcloud" style={{ marginBottom: 12 }}>
                  {d.primary_keys?.length ? d.primary_keys.map((k) => <span key={k} className="tag b">{k}</span>) : <span className="muted" style={{ fontSize: 12 }}>None</span>}
                </div>
                <div className="lbl2">NOT NULL</div>
                <div className="tagcloud" style={{ marginBottom: 12 }}>
                  {d.not_null_columns?.length ? d.not_null_columns.map((k) => <span key={k} className="tag g">{k}</span>) : <span className="muted" style={{ fontSize: 12 }}>None</span>}
                </div>
                <div className="lbl2">Unique · Foreign keys</div>
                <div style={{ fontSize: 12.5 }}>{d.unique_constraints?.length || 0} unique · {d.foreign_keys?.length || 0} foreign</div>
              </div>
            ))}
          </div></>
        )}
        {nn?.details && (
          <><div className="gap" /><div className="card blk" style={{ padding: '12px 6px 2px' }}>
            <h4 style={{ padding: '0 10px' }}>NOT NULL validation<span className="sp" />{nn.status && <Status s={nn.status} />}</h4>
            <table className="mini"><thead><tr><th>Column</th><th className="r">Snowflake nulls</th><th className="r">Result</th></tr></thead>
              <tbody>{nn.details.map((d, i) => (
                <tr key={i}><td><b>{d.column}</b></td><td className={`r mono${d.snowflake_null_count > 0 ? ' bad-t' : ''}`}><Num v={d.snowflake_null_count} /></td>
                  <td className="r">{d.validation_status && <Status s={d.validation_status} />}</td></tr>
              ))}</tbody></table>
          </div></>
        )}
        {warns.length > 0 && (
          <><div className="gap" /><div className="card blk">
            <button type="button" className={`fold${warnOpen ? ' open' : ''}`} onClick={() => setWarnOpen((o) => !o)}>
              <Ico n="alert" />Constraint warnings ({warns.length})<span className="sp" /><Ico n="right" className="chev" />
            </button>
            {warnOpen && <div style={{ marginTop: 12 }}>{warns.map((w, i) => <div className="issue warn" key={i}><Ico n="alert" /><p>{w}</p></div>)}</div>}
          </div></>
        )}
      </>
    );
  } else {
    // a row-count difference (or a failed check) is critical; anything else is a warning
    // differences the pipeline makes on purpose (columns it adds, values it rewrites...). Pipeline Studio runs list them
    const expected = t.expected_differences || [];
    const notes = t.transformation_notes || [];
    pane = (
      <>
        {issues.length ? issues.map((iss, i) => {
          const warn = t.status === 'WARNING' || (t.status === 'CRITICAL' && !/^Row count mismatch/.test(iss));
          return (
            <div className={`issue${warn ? ' warn' : ''}`} key={i}><Ico n={warn ? 'alert' : 'xc'} /><div><p>{iss}</p>{t._t > 0 && <small>Detected {ago(t._t)} · {stamp(t._t)}</small>}</div></div>
          );
        }) : (
          <div className="card allgood"><div className="art"><Ico n="check" /></div><h3>No issues</h3><p>{expected.length ? 'Every difference is one the pipeline makes on purpose.' : 'Every check passed on the last run.'}</p></div>
        )}
        {notes.map((n) => <div className="issue warn" key={n}><Ico n="alert" /><div><p>{n}</p></div></div>)}
        {expected.length > 0 && (
          <><div className="gap" /><div className="card blk"><h4><span className="ok-t"><Ico n="check" /></span>Expected, made by the pipeline ({expected.length})</h4>
            {expected.map((x) => <p key={x} className="muted" style={{ margin: '6px 0 0' }}>{x}</p>)}</div></>
        )}
      </>
    );
  }

  return (
    <>
      <div className="dr-head">
        <div className="dr-top">
          <div className="dr-path">
            <div className="dr-end"><div className="k"><i style={{ background: 'var(--blue)' }} />{t._engine} · {t._src}</div>
              <div className="v" data-tip={t.table_name}>{t.table_name}</div>
              <div className="s" data-tip={t.source_server ? `${t._engine} server ${t.source_server}` : undefined}>
                {srcWhere(t)}{t.source_server && <> · <span className="mono">{t.source_server}</span></>}
              </div></div>
            <div className="dr-flow"><Ico n="arrow" /></div>
            <div className="dr-end"><div className="k"><i style={{ background: 'var(--red)' }} />Snowflake</div>
              <div className="v" data-tip={t.snowflake_table}>{t.snowflake_table}</div><div className="s">{t.target_database}.{t.target_schema}</div></div>
          </div>
          <button type="button" className="btn sm icon ghost" onClick={onClose} data-tip="Close (Esc)" aria-label="Close"><Ico n="x" /></button>
        </div>
        <div className="dr-sub">
          <Status s={busy ? 'RUNNING' : t.status} />
          {t.pipeline_name !== 'Unknown' && (
            <span className="dr-pipe" data-tip={t.pipeline_id ? `StreamSets pipeline ${t.pipeline_id}` : 'StreamSets pipeline'}>
              <Ico n="grid" /><b>{t.pipeline_name}</b>
            </span>
          )}
          {t._t > 0 && <span><Ico n="clock" />{ago(t._t)} · {stamp(t._t)}</span>}
          {t.validation_time > 0 && <span data-tip="How long this check took">took {dur(Math.max(1, Math.round(t.validation_time)))}</span>}
          {toTime(t.Snowflake_Last_Updated) > 0 && (
            <span data-tip={`Snowflake table last changed ${stamp(toTime(t.Snowflake_Last_Updated))}`}>
              <Ico n="db" />Snowflake data {ago(toTime(t.Snowflake_Last_Updated))}
            </span>
          )}
          <span className="sp" />
          <button type="button" className="btn sm" onClick={() => onCopy(t.snowflake_table)}><Ico n="copy" />Copy name</button>
          {canRefresh !== 'hidden' && (
            <button type="button" className="btn sm primary" disabled={busy || canRefresh !== 'active'} onClick={() => onRevalidate([t])}
              data-tip={refreshBlocked(t, canRefresh)}>
              <Ico n="refresh" className={busy ? 'spin' : ''} />{busy ? 'Validating…' : 'Re-validate'}
            </button>
          )}
        </div>
        <div className="tabs" ref={tabsRef}>
          {tabs.map(([k, l, n, bad]) => (
            <button type="button" key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {l}{n != null && <span className={`n${bad ? ' bad' : ''}`}>{bad ? `${bad}/${n}` : n}</span>}
            </button>
          ))}
          <span className="ink" style={ink} />
        </div>
      </div>
      <div className="dr-body"><div className="pane" key={`${t._key}-${tab}`}>{pane}</div></div>
    </>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Run dock, one streaming job per database
// ═══════════════════════════════════════════════════════════════════════════════
// What the validation script prints:
//   "✅ [12/40] MY_TABLE - PASSED"            first result for a table (idx is submit order, not progress)
//   "✅ Completed pipeline 2/5: NAME"         pipelines finish in parallel, so this is the real progress
//   "Total Validated: 310" / "✅ Passed: 290"  final, retry-corrected totals
//   "CORE not updated"                        run saved to STG only; the page won't show it
const runStamp = (s) => { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
// AD display names carry a suffix like "[JRDUS NON-J&J]"; older rows were saved with it
const cleanName = (n) => (n || '').replace(/\s*\[[^\]]*\]/g, '').trim();
const dur = (sec) => (sec == null ? '' : sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`);
const ROW_RE = /\[\d+\/(\d+)\]\s+.+?\s+-\s+(.+)$/;
const PIPE_COUNT_RE = /Starting validation of (\d+) pipeline/;
const PIPE_DONE_RE = /Completed pipeline (\d+)\/(\d+)/;
const TOTAL_RE = /^Total Validated:\s*(\d+)/;
const PASSED_RE = /^✅ Passed:\s*(\d+)/;
const WARN_SUM_RE = /^🟡 Warnings:\s*(\d+)/;

// ── Run log: colour by meaning, section headers, filter/search, jump to errors,
// folded Python noise, table results as rows. Pure display: the raw lines are untouched.
const LOG_RULE_RE = /^\s*[=\-─]{8,}\s*$/;
const LOG_ROW_RE = /^\s*(?:✅|🚨|🟡|⚠️|⏱️|⊘)?\s*(?:\[(\d+)\/(\d+)\]\s+)?(.+?)\s+-\s+(PASSED|CRITICAL|WARNING|ERROR|FAULTY|TIMEOUT|TABLE_NOT_FOUND|Timed out after .+|Table does not exist in Snowflake)\s*$/;
const LOG_PYWARN_RE = /^(?:[A-Za-z]:\\|\/)\S.*?:\d+: \w*Warning: /;
const LOG_CODE_RE = /^\s{2,}[\w.[\]]+\s*(?:=|\()/; // the source line Python echoes under a warning
const LOG_TB_RE = /^Traceback \(most recent call last\):/;
// Tones: 'bad' = the run itself went wrong (a table couldn't be checked, a crash); 'crit' = a table was
// checked and its data doesn't match (Critical / Faulty). Errors and Critical are separate log filters.
const ROW_TONE = (s) => (s === 'PASSED' ? ['ok', 'Passed'] : s === 'WARNING' ? ['warn', 'Warning'] : s === 'ERROR' ? ['bad', 'Error']
  : /^(CRITICAL|FAULTY)$/.test(s) ? ['crit', s[0] + s.slice(1).toLowerCase()]
  : /^(TIMEOUT|Timed out)/.test(s) ? ['warn', 'Timeout'] : ['warn', 'Not found']);

function lineTone(l, text) {
  const zero = /:\s*0\s*$/.test(text); // "❌ Errors: 0" is good news
  if (/Completed in /.test(text)) return '';
  if (l.type === 'error' || (/^\s*(?:❌|🔴)/.test(text) && !zero) || /^\s*Error: /.test(text)) return 'bad';
  if (/^\s*🚨/.test(text) && !zero) return 'crit';
  if ((/^\s*(?:⚠️|🟡|⊘|⏹️)/.test(text) || (/^\s*⏱️/.test(text) && /time(?:d)? ?out/i.test(text))) && !zero) return 'warn';
  if (l.type === 'success' || /^\s*✅/.test(text)) return 'ok';
  if (l.type === 'status' || l.type === 'info') return 'info';
  if (/^\s*•/.test(text)) return 'dim';
  return '';
}

function parseLog(logs) {
  const items = [];
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    const text = l.message || '';
    const key = l.seq || `x${i}`;
    if (l.type === 'separator') { items.push({ kind: 'sep', key }); continue; }
    if (LOG_RULE_RE.test(text)) continue; // banners become headers below
    const prevRule = i > 0 && LOG_RULE_RE.test(logs[i - 1].message || '');
    const nextRule = i + 1 < logs.length && LOG_RULE_RE.test(logs[i + 1].message || '');
    // A title between two rules (the script's print_header). Summary tables also sit between
    // rules, but their column line starts with "#" and their rows with a number: keep those as text.
    if (prevRule && nextRule && !/^\s*(?:❌|#|\d)/.test(text)) { items.push({ kind: 'head', key, l, text: text.trim() }); continue; }
    if (LOG_TB_RE.test(text)) {
      const lines = [text];
      while (i + 1 < logs.length && /^\s/.test(logs[i + 1].message || '')) lines.push(logs[++i].message);
      if (i + 1 < logs.length && logs[i + 1].type !== 'separator' && !LOG_RULE_RE.test(logs[i + 1].message || '')) lines.push(logs[++i].message);
      items.push({ kind: 'fold', key, l, tone: 'bad', title: `Error details: ${lines[lines.length - 1].trim()}`, lines });
      continue;
    }
    if (LOG_PYWARN_RE.test(text)) {
      const lines = [text];
      if (i + 1 < logs.length && LOG_CODE_RE.test(logs[i + 1].message || '')) lines.push(logs[++i].message);
      const what = (text.match(/: (\w*Warning): (.*)$/) || []);
      items.push({ kind: 'fold', key, l, tone: 'dim', title: `${what[1] || 'Warning'} from a library: ${(what[2] || '').slice(0, 90)}…`, lines });
      continue;
    }
    const m = text.match(LOG_ROW_RE);
    if (m) {
      const [tone, label] = ROW_TONE(m[4]);
      items.push({ kind: 'row', key, l, text, tone, label, idx: m[1], n: m[2], name: m[3].trim(), detail: /^(Timed out|Table does)/.test(m[4]) ? m[4] : '' });
      continue;
    }
    items.push({ kind: 'line', key, l, text, tone: lineTone(l, text) });
  }
  return items;
}

const LOG_FILTERS = [['all', 'All'], ['bad', 'Errors'], ['crit', 'Critical'], ['warn', 'Warnings'], ['row', 'Tables']];

function LogView({ logs, open, done }) {
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [unfolded, setUnfolded] = useState(() => new Set());
  const boxRef = useRef(null);
  const stick = useRef(true); // follow new lines only while the reader is at the bottom
  const jump = useRef(-1);
  const items = useMemo(() => parseLog(logs), [logs]);
  const counts = useMemo(() => {
    const c = { all: 0, bad: 0, crit: 0, warn: 0, row: 0 };
    items.forEach((it) => {
      if (it.kind === 'sep' || it.kind === 'head') return;
      c.all++;
      if (it.tone === 'bad') c.bad++;
      if (it.tone === 'crit') c.crit++;
      if (it.tone === 'warn') c.warn++;
      if (it.kind === 'row') c.row++;
    });
    return c;
  }, [items]);
  const ql = q.trim().toLowerCase();
  const shown = useMemo(() => items.filter((it) => {
    if (it.kind === 'sep' || it.kind === 'head') return filter === 'all' && !ql;
    if (filter === 'row' ? it.kind !== 'row' : filter !== 'all' && it.tone !== filter) return false;
    if (!ql) return true;
    return (it.lines ? it.lines.join('\n') : it.text).toLowerCase().includes(ql);
  }), [items, filter, ql]);

  useEffect(() => {
    const box = boxRef.current;
    if (open && box && stick.current) box.scrollTop = box.scrollHeight;
  }, [shown, open]);
  useEffect(() => { jump.current = -1; }, [filter, ql]);

  const onScroll = () => {
    const b = boxRef.current;
    if (b) stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24;
  };
  const nextError = () => {
    const els = boxRef.current?.querySelectorAll('[data-bad]');
    if (!els?.length) return;
    jump.current = (jump.current + 1) % els.length;
    stick.current = false;
    els[jump.current].scrollIntoView({ block: 'center', behavior: 'smooth' });
    els[jump.current].classList.remove('flash'); void els[jump.current].offsetWidth; els[jump.current].classList.add('flash');
  };
  const ts = (s) => { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-US', { hour12: false }); };
  const toggle = (k) => setUnfolded((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  return (
    <>
      {open && (
        <div className="log-bar">
          <div className="seg-ctl sm">
            {LOG_FILTERS.map(([k, label]) => (
              <button type="button" key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
                {label}<span className={`n${(k === 'bad' || k === 'crit') && counts[k] ? ' bad' : k === 'warn' && counts.warn ? ' warn' : ''}`}>{fmt(counts[k])}</span>
              </button>
            ))}
          </div>
          <label className="log-q">
            <Ico n="search" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search log" aria-label="Search log" autoComplete="off" spellCheck={false} />
            {q && <button type="button" className="clr" onClick={() => setQ('')} aria-label="Clear search"><Ico n="x" /></button>}
          </label>
          {counts.bad > 0 && (
            <button type="button" className="btn sm log-jump" onClick={nextError} data-tip="Scroll to the next error">
              <Ico n="down" />{counts.bad === 1 ? '1 error' : `${fmt(counts.bad)} errors`}
            </button>
          )}
        </div>
      )}
      <div className={`log${open ? ' open' : ''}`} ref={boxRef} onScroll={onScroll}>
        {logs.length === 0 && <div className="lg"><span className="ts">{done ? 'This run wrote no log.' : 'Connecting…'}</span></div>}
        {logs.length > 0 && shown.length === 0 && <div className="lg"><span className="dim">Nothing matches.</span></div>}
        {shown.map((it) => {
          if (it.kind === 'sep') return <hr key={it.key} />;
          if (it.kind === 'head') return <div key={it.key} className="lg-head"><span>{it.text}</span></div>;
          const bad = it.tone === 'bad' ? { 'data-bad': '' } : {};
          if (it.kind === 'row') {
            return (
              <div key={it.key} className={`lg lg-row ${it.tone}`} {...bad}>
                <span className="ts">{ts(it.l.timestamp)}</span>
                <span className="lg-r">
                  <span className={`pill ${it.tone}`}>{it.label}</span>
                  <b>{it.name}</b>
                  {it.detail && <span className="dim">{it.detail}</span>}
                  {it.idx && <span className="of">{it.idx}/{it.n}</span>}
                </span>
              </div>
            );
          }
          if (it.kind === 'fold') {
            const isOpen = unfolded.has(it.key);
            return (
              <div key={it.key} className={`lg lg-fold ${it.tone}`} {...bad}>
                <span className="ts">{ts(it.l.timestamp)}</span>
                <span>
                  <button type="button" className={`fold-t${isOpen ? ' open' : ''}`} onClick={() => toggle(it.key)}>
                    <Ico n="right" />{it.title}
                  </button>
                  {isOpen && <span className="fold-b">{it.lines.join('\n')}</span>}
                </span>
              </div>
            );
          }
          return (
            <div key={it.key} className={`lg ${it.tone}`} {...bad}>
              <span className="ts">{ts(it.l.timestamp)}</span><span>{it.text}</span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function RunJob({ db, runId, watch, onDone, openLog = false }) {
  const [logs, setLogs] = useState([]);
  const [code, setCode] = useState(null);
  const [stopped, setStopped] = useState(false);
  const [prog, setProg] = useState(null); // { done, total } pipelines
  const [tally, setTally] = useState({ pass: 0, warn: 0, fail: 0 });
  // single pipeline runs only print "Completed pipeline 1/1" at the very end,
  // so until then count table results against that pipeline's table total
  const [pipeCount, setPipeCount] = useState(null);
  const [tblTotal, setTblTotal] = useState(null);
  const [logOpen, setLogOpen] = useState(openLog);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    // watch = a run already going or finished (anyone's, any server): replay its log from Postgres, never start one.
    // If the connection drops mid-run (VPN blip, proxy timeout, server restart) we reconnect and resume
    // from the last line we got, so the panel doesn't flip to "Failed" while the run is still going.
    let es = null, finished = false, published = true, total = null;
    let id = runId, lastSeq = 0, tries = 0, retryTimer = null, openedAt = 0;
    // lines arrive in bursts (a replay can be thousands); render once per frame, not once per line
    let pend = [], pass = 0, warn = 0, fail = 0, raf = 0;
    const paint = () => {
      raf = 0;
      if (pend.length) {
        const add = pend; pend = [];
        setLogs((prev) => { const next = prev.concat(add); return next.length > 1500 ? next.slice(-1200) : next; });
      }
      if (pass || warn || fail) {
        const p = pass, w = warn, f = fail; pass = 0; warn = 0; fail = 0;
        setTally((tl) => ({ pass: tl.pass + p, warn: tl.warn + w, fail: tl.fail + f }));
      }
    };
    const queue = (line) => { pend.push(line); if (!raf) raf = requestAnimationFrame(paint); };
    const finish = (rc, wasStopped = false) => {
      if (finished) return;
      finished = true;
      if (raf) { cancelAnimationFrame(raf); paint(); }
      setCode(rc);
      setStopped(wasStopped);
      es?.close();
      doneRef.current(db, rc, published, wasStopped);
    };
    const onMessage = (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.type === 'run') { id = data.run_id; return; }   // sent before the log is read, so it proves nothing yet
      tries = 0;
      if (data.seq) { if (data.seq <= lastSeq) return; lastSeq = data.seq; }
      if (data.type !== 'done') queue(data);
      const msg = (data.message || '').trim();
      let m;
      if ((m = msg.match(ROW_RE))) {
        setTblTotal(+m[1]);
        if (/^PASSED\b/.test(m[2])) pass++; else if (/^WARNING\b/.test(m[2])) warn++; else fail++;
      } else if ((m = msg.match(PIPE_COUNT_RE))) {
        setPipeCount(+m[1]);
      } else if ((m = msg.match(PIPE_DONE_RE))) {
        setProg({ done: +m[1], total: +m[2] });
      } else if ((m = msg.match(TOTAL_RE))) {
        total = +m[1];
      } else if ((m = msg.match(PASSED_RE)) && total != null) {
        if (raf) { cancelAnimationFrame(raf); paint(); }
        pass = 0; warn = 0; fail = 0;
        setTally({ pass: +m[1], warn: 0, fail: Math.max(0, total - m[1]) });
      } else if ((m = msg.match(WARN_SUM_RE)) && total != null) {
        setTally((tl) => ({ ...tl, warn: +m[1], fail: Math.max(0, tl.fail - m[1]) }));
      } else if (msg.includes('CORE not updated')) {
        published = false;
      }
      if (data.type === 'done') finish(data.returncode, !!data.stopped);
    };
    const lost = (why) => {
      if (finished) return;
      es?.close();
      if (Date.now() - openedAt > 30000) tries = 0;   // it held for a while: a quiet run behind a proxy that cuts long streams
      // 4xx won't fix itself, and without a run id there is nothing to resume
      if (!id || (why.status >= 400 && why.status < 500) || tries >= 20) {
        queue({ type: 'error', message: why.text, timestamp: new Date().toISOString() });
        finish(-1);
        return;
      }
      tries++;
      if (tries === 1) queue({ type: 'info', message: 'Connection dropped, reconnecting…', timestamp: new Date().toISOString() });
      retryTimer = setTimeout(connect, Math.min(1000 * 2 ** (tries - 1), 10000));
    };
    const connect = () => {
      openedAt = Date.now();
      es = apiEventSource(id
        ? `/api/it-validation-stream?run_id=${encodeURIComponent(id)}&after=${lastSeq}`
        : `/api/run-it-validation?db=${encodeURIComponent(db)}`);
      es.onmessage = onMessage;
      es.onerror = (e) => lost({ status: e?.status, text: e?.status ? `Server returned ${e.status}${e.message ? ` ${e.message}` : ''}` : 'Connection lost to server' });
      es.onend = () => lost({ text: 'The server closed the connection' }); // closed without a 'done' event
    };
    if (watch) id = runId;
    connect();
    return () => { finished = true; clearTimeout(retryTimer); if (raf) cancelAnimationFrame(raf); es?.close(); };
  }, [db, runId, watch]);

  const running = code === null;
  const tblDone = tally.pass + tally.warn + tally.fail;
  const byTables = !prog && pipeCount === 1 && tblTotal > 0;
  const pct = prog ? Math.round((prog.done / prog.total) * 100)
    : byTables ? Math.min(99, Math.round((tblDone / tblTotal) * 100)) : 0;
  const hasPct = !!prog || byTables;
  const label = RUN_DBS.find((d) => d.id === db)?.label || db;

  return (
    <div className={`job${running ? '' : code === 0 ? ' done' : ' fail'}`}>
      <div className="job-top">
        <SrcIco src={label} />{label}
        <span className="sp" />
        <span className={`pc${running && hasPct ? ' big' : ''}`}>{!running ? (stopped ? 'Stopped' : code === 0 ? 'Complete' : 'Failed') : hasPct ? <>{pct}<small>%</small></> : 'Starting…'}</span>
      </div>
      <div className={`prog${running && !hasPct ? ' indet' : ''}`}><i style={{ width: `${pct}%` }} /></div>
      <div className="job-stats">
        {prog && <span><b>{prog.done}</b>/{prog.total} pipelines</span>}
        {byTables && <span><b>{Math.min(tblDone, tblTotal)}</b>/{tblTotal} tables</span>}
        <span className="ok-t"><b>{tally.pass}</b> passed</span>
        {tally.warn > 0 && <span className="warn-t"><b>{tally.warn}</b> warning{tally.warn === 1 ? '' : 's'}</span>}
        <span className="bad-t"><b>{tally.fail}</b> failing</span>
      </div>
      <button type="button" className={`log-toggle${logOpen ? ' open' : ''}`} onClick={() => setLogOpen((o) => !o)}>
        <Ico n="right" />{logOpen ? 'Hide' : 'Show'} log
      </button>
      <LogView logs={logs} open={logOpen} done={!running} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Main view
// ═══════════════════════════════════════════════════════════════════════════════
export default function ITChecksView({
  reportData, reportKey, availableRuns = [], runsMerged, newestDate, oldestDate, runsLoading, isLoading, loadError,
  onLoadRuns, onRevalidateTable, canRun, canSwitch, onSwitch,
}) {
  // ── table data ──
  const allTables = useMemo(() => {
    if (!reportData?.pipeline_results) return [];
    return reportData.pipeline_results.flatMap((pipeline) =>
      (pipeline?.validation_results?.table_validations || []).map((table) => {
        const rc = table.row_counts || { source: 0, snowflake: 0, match: false };
        const t = {
          ...table,
          pipeline_name: pipeline.pipeline_name || 'Unknown',
          source_db: table._source_db || '',
          // per-table annotation from multi-run merge wins over the pipeline value
          source_schema: table._source_schema || pipeline.source_schema || 'Unknown',
          source_database: table._source_database || pipeline.source_database || '', // runs before it was saved have none
          source_server: table._source_server || pipeline.source_server || '',       // host:port; older runs have none
          pipeline_id: table._pipeline_id || pipeline.pipeline_id || '',             // StreamSets pipeline id; older runs have none
          target_database: table._snowflake_database || pipeline.snowflake_database || 'Unknown',
          target_schema: table._snowflake_schema || pipeline.snowflake_schema || 'Unknown',
          table_name: table.table_name || 'Unknown',
          snowflake_table: table.snowflake_table || 'Unknown',
          status: table.status || 'Unknown',
          row_counts: rc,
          Last_Checked: table.Last_Checked || '',
        };
        // db + schema are part of the key: the same table name can exist in several of each
        t._key = `${t.source_db}|${t.source_schema}|${t.pipeline_name}|${t.table_name}`;
        t._src = sourceOf(t.source_db);
        // database type of the source: written by the run since source_type was added, else from the name
        t._engine = table._source_type || pipeline.source_type || engineOf(t._src);
        t._t = toTime(t.Last_Checked);
        t._hasRows = !!table.row_counts; // absent on ERROR / TIMEOUT / NOT FOUND rows
        t._rs = Number(rc.source) || 0;
        t._rt = Number(rc.snowflake) || 0;
        t._match = !!rc.match;
        return t;
      }));
  }, [reportData]);
  const byKey = useMemo(() => new Map(allTables.map((t) => [t._key, t])), [allTables]);
  const booting = !reportData; // first load: show the page with placeholders instead of a spinner
  const bootFailed = booting && !isLoading && !!loadError;
  const sources = useMemo(() => uniq(allTables.map((t) => t._src)), [allTables]);

  // ── URL state ──
  // Everything you'd want in a shared link or on Back/Forward lives in the query string:
  //   /dqe?check=IT_Checks&status=CRITICAL&db=Insight7&q=MGR&srcSchema=MGR&sort=drift&dir=desc  (default sort: table_name asc)
  //        &page=2&size=100&table=<source_db>|<schema>|<pipeline>|<table>&tab=columns&run=<load_date>&run=<load_date>
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  // The router's location, not window.location: they're the same in the app, but
  // only the router's is right under any other router (tests, embedding).
  const location = useLocation();
  const locRef = useRef(location);
  locRef.current = location;
  const search = sp.toString();
  const urlState = useMemo(() => {
    const p = new URLSearchParams(search);
    return {
      q: p.get('q') || '',
      // a hand-edited or outdated link falls back to the default instead of an empty page
      statusKey: TILE_NAME[p.get('status')] ? p.get('status') : 'ALL',
      // an older link may name an environment (db=Lift_PROD): read it as its source
      db: readDb(p),
      f: readF(p),
      sort: { key: SORT_KEYS.includes(p.get('sort')) ? p.get('sort') : 'table_name', dir: p.get('dir') === 'desc' ? 'desc' : 'asc' },
      page: Math.max(1, parseInt(p.get('page'), 10) || 1),
      size: PAGE_SIZES.includes(+p.get('size')) ? +p.get('size') : 50,
      openKey: p.get('table'),
      tab: DRAWER_TABS.includes(p.get('tab')) ? p.get('tab') : 'overview',
      appliedRuns: p.getAll('run'),
    };
  }, [search]);
  const { q, statusKey, db, f, sort, page, size, openKey, tab, appliedRuns } = urlState;

  // Several setters often fire in one click (status + page + …). Collect them and
  // write the URL once, starting from the live location so nothing gets clobbered.
  const pending = useRef(null);
  const write = useCallback((mutate, { push = false, state } = {}) => {
    if (!pending.current) {
      pending.current = { p: new URLSearchParams(locRef.current.search), push: false, state: undefined };
      queueMicrotask(() => {
        const { p, push: doPush, state: st } = pending.current;
        pending.current = null;
        if (p.toString() === new URLSearchParams(locRef.current.search).toString()) return;
        setSp(p, { replace: !doPush, state: st ?? locRef.current.state });
      });
    }
    mutate(pending.current.p);
    if (push) pending.current.push = true;
    if (state) pending.current.state = state;
  }, [setSp]);
  const { setQ, setStatusKey, setDbState, setF, setSort, setPage, setSize, setAppliedRuns, setTab } = useMemo(() => ({
    setQ: (v) => write((p) => put(p, 'q', val(v, p.get('q') || ''), '')),
    setStatusKey: (v) => write((p) => put(p, 'status', val(v, p.get('status') || 'ALL'), 'ALL'), { push: true }),
    setDbState: (v) => write((p) => put(p, 'db', val(v, readDb(p)), 'all'), { push: true }),
    setF: (v) => write((p) => writeF(p, val(v, readF(p))), { push: true }),
    setSort: (v) => write((p) => {
      const nx = val(v, { key: p.get('sort') || 'table_name', dir: p.get('dir') || 'asc' });
      put(p, 'sort', nx.key, 'table_name'); put(p, 'dir', nx.dir, 'asc');
    }),
    setPage: (v) => write((p) => put(p, 'page', val(v, +p.get('page') || 1), 1)),
    setSize: (v) => write((p) => put(p, 'size', val(v, +p.get('size') || 50), 50)),
    setAppliedRuns: (runs) => write((p) => { p.delete('run'); runs.forEach((r) => p.append('run', r)); }, { push: true }),
    setTab: (v) => write((p) => put(p, 'tab', v, 'overview')),
  }), [write]);
  // Opening the drawer pushes a history entry (so Back closes it); closing pops that entry.
  const setOpenKey = useCallback((v) => {
    const cur = new URLSearchParams(locRef.current.search).get('table');
    if (!v) {
      if (!cur) return;
      if (locRef.current.state?.itcDrawer) { navigate(-1); return; }
      write((p) => { p.delete('table'); p.delete('tab'); });
      return;
    }
    write((p) => { p.set('table', v); p.delete('tab'); }, cur ? {} : { push: true, state: { itcDrawer: true } });
  }, [navigate, write]);
  // ── which tables can be re-validated ──
  // Re-validate works for a source whose connection this server has configured: Oracle through
  // oracle_connections (or the default), HAQ / Lift through their IT validation config (sources).
  // Until the list arrives the server's default connection is assumed.
  const [conns, setConns] = useState({ configured: [], has_default: true, sources: [] });
  useEffect(() => {
    if (!canRun) return undefined;
    let alive = true;
    apiJson('/dq/oracle_connections')
      .then((d) => { if (alive && d) setConns({ configured: Array.isArray(d.configured) ? d.configured : [], has_default: !!d.has_default, sources: Array.isArray(d.sources) ? d.sources : [] }); })
      .catch((err) => console.error('IT Checks re-validate connections:', err)); // keep the default: a re-validate then says what's wrong
    return () => { alive = false; };
  }, [canRun]);
  const canRefreshTable = useCallback((t) => {
    if (!canRun) return 'hidden';
    if (/^(mariadb|sql server)$/i.test(t._engine || '')) return conns.sources.includes(t._src) ? 'active' : 'no-connection';
    if (!/^oracle$/i.test(t._engine || '')) return 'unsupported';
    if (conns.has_default) return 'active';
    const key = (t.source_db || t.target_database || '').toUpperCase();
    return key && conns.configured.some((k) => key.includes(String(k).toUpperCase())) ? 'active' : 'no-connection';
  }, [canRun, conns]);

  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(() => new Set());
  const [flash, setFlash] = useState({});
  const [focus, setFocus] = useState(-1);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [openMs, setOpenMs] = useState(null);
  const [compactRows, setCompactRows] = useState(false);
  const [toasts, setToasts] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingRuns, setPendingRuns] = useState([]);
  const [runModal, setRunModal] = useState(false);
  const [runSel, setRunSel] = useState({});
  // Run history lives in the URL (?history=all for the list, ?history=<run id> for one log), so
  // Back closes it and a run log can be shared as a link. histData holds what was fetched.
  const [histData, setHistData] = useState(null); // { runs, loading, error }
  const [ask, setAsk] = useState(null); // in-page confirm: { title, body, ok, danger, run }
  const askOk = useRef(null);
  useEffect(() => { if (ask) askOk.current?.focus(); }, [ask]);
  const [run, setRun] = useState(null); // { id, dbs, codes: {db: code|null}, unpublished: [db], min, full, watch: {db: true}, by: {db: status}, stopping, stopped }
  const runSeq = useRef(0);
  const searchRef = useRef(null);
  const resultsRef = useRef(null);
  const toastId = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // ── toasts ──
  const dismissToast = useCallback((id) => setToasts((ts) => ts.filter((x) => x.id !== id)), []);
  const toast = useCallback((kind, title, sub, onClick) => {
    const id = ++toastId.current;
    setToasts((ts) => [{ id, kind, title, sub, onClick }, ...ts].slice(0, 4));
    setTimeout(() => dismissToast(id), 5000);
  }, [dismissToast]);

  // A failed reload leaves the old data on screen, so say what happened. With
  // nothing on screen the page itself shows the error, so no toast as well.
  useEffect(() => { if (loadError && reportData) toast('bad', "Couldn't load results", loadError); }, [loadError]); // eslint-disable-line react-hooks/exhaustive-deps

  const onSearch = useCallback((v) => { setQ(v); setPage(1); setFocus(-1); }, [setQ, setPage]);

  // re-prune filters when data loads (a shared link may name tables that are gone),
  // against results for the runs the URL names only
  useEffect(() => {
    if (!allTables.length || reportKey !== appliedRuns.join('|')) return;
    write((p) => {
      const cur = readF(p);
      const nx = prune(cur, allTables, readDb(p));
      if (F_ORDER.some((k) => nx[k].length !== cur[k].length)) writeF(p, nx);
    });
  }, [allTables, reportKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Picked runs (?run=) are loaded by the engine page, which follows the URL:
  // picking runs, Back/Forward and a pasted link all go through it.

  const setFilter = (key, v) => { setF((cur) => prune({ ...cur, [key]: v }, allTables, db)); setPage(1); };
  const setDb = (next) => { setDbState(next); setF((cur) => prune(cur, allTables, next)); setPage(1); setFocus(-1); };
  const pickStatus = (k) => {
    setStatusKey((cur) => (cur === k && k !== 'ALL' ? 'ALL' : k));
    setPage(1); setFocus(-1);
    resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const clearAll = () => {
    write((p) => { writeF(p, EMPTY_F); ['q', 'status', 'db', 'page'].forEach((k) => p.delete(k)); }, { push: true });
  };

  // ── filtering ──
  // Every filter but the source one. The flow diagram's source cards count from
  // this, so picking a source doesn't zero out the others.
  const baseAnySource = useMemo(() => {
    const s = q.toLowerCase();
    return allTables.filter((t) => {
      if (!passes(t, f)) return false;
      if (s && !t.table_name.toLowerCase().includes(s) && !t.snowflake_table.toLowerCase().includes(s) && !srcWhere(t).toLowerCase().includes(s)) return false;
      return true;
    });
  }, [allTables, f, q]);
  const base = useMemo(() => (db === 'all' ? baseAnySource : baseAnySource.filter((t) => t._src === db)), [baseAnySource, db]);

  const visible = useMemo(() => {
    const list = statusKey === 'ALL' ? base : base.filter((t) => tileOf(t.status) === statusKey);
    const m = sort.dir === 'asc' ? 1 : -1;
    const val = (t) => {
      switch (sort.key) {
        case 'table_name': return t.table_name.toLowerCase();
        case 'snowflake_table': return t.snowflake_table.toLowerCase();
        case 'status': return SEVERITY[t.status] ?? 9;
        case 'rows': return t._rs;
        case 'drift': return !t._hasRows ? -1 : Math.abs(t._rs - t._rt); // rows off, same number the column shows
        case 'checked': return t._t;
        default: return 0;
      }
    };
    return [...list].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x < y) return -m;
      if (x > y) return m;
      return a.table_name.localeCompare(b.table_name);
    });
  }, [base, statusKey, sort]);

  // The hero, tiles and source cards answer a source pick at once; the table
  // map and the table list (hundreds of cells and rows) follow a moment later
  // in a render React can interrupt, so the top of the page never stalls.
  const listView = useDeferredValue(visible);
  const mapDb = useDeferredValue(db);
  // Once results are in, a link naming what isn't there (a source with no tables
  // in these runs, a table that's gone, a page past the end) is corrected in
  // place rather than showing an empty page or a drawer that never opens.
  // Only against results for the runs the URL names: right after a run change the
  // old results are still up for a moment and would wrongly prune the link.
  const runsInUrl = appliedRuns.join('|');
  useEffect(() => {
    if (booting || isLoading || reportKey !== runsInUrl) return;
    let gone = null;
    write((p) => {
      // values the page ignored when reading the link (see urlState) go too
      if (p.has('status') && !TILE_NAME[p.get('status')]) p.delete('status');
      if (p.has('sort') && !SORT_KEYS.includes(p.get('sort'))) { p.delete('sort'); p.delete('dir'); }
      if (p.has('size') && !PAGE_SIZES.includes(+p.get('size'))) p.delete('size');
      if (p.has('tab') && !DRAWER_TABS.includes(p.get('tab'))) p.delete('tab');
      const d = p.get('db');
      if (d && !sources.includes(sourceOf(d))) p.delete('db');
      else if (d && d !== sourceOf(d)) p.set('db', sourceOf(d));
      const k = p.get('table');
      if (k && !byKey.has(k)) { gone = k.split('|').pop(); p.delete('table'); p.delete('tab'); }
      const last = Math.max(1, Math.ceil(visible.length / size));
      if (+p.get('page') > last) put(p, 'page', last, 1);
    });
    if (gone) toast('info', `${gone} isn't in these results`, 'It may be in other runs, or it was renamed.');
  }, [booting, isLoading, reportKey, runsInUrl, sources, byKey, visible.length, size]); // eslint-disable-line react-hooks/exhaustive-deps

  const pages = Math.max(1, Math.ceil(listView.length / size));
  const curPage = Math.min(page, pages);
  const start = (curPage - 1) * size;
  const rows = useMemo(() => listView.slice(start, start + size), [listView, start, size]);
  const visibleKeys = useMemo(() => new Set(listView.map((t) => t._key)), [listView]);

  // ── summary ──
  const counts = useMemo(() => {
    const c = { ALL: base.length, PASSED: 0, CRITICAL: 0, WARNING: 0, FAULTY: 0, ERROR: 0, MISSING: 0 };
    base.forEach((t) => { const k = tileOf(t.status); if (k in c) c[k]++; });
    return c;
  }, [base]);
  const total = base.length;
  const pct = total ? (counts.PASSED / total) * 100 : 0;
  const failing = total - counts.PASSED;
  const health = useMemo(() => {
    const h = {};
    sources.forEach((s) => {
      const own = baseAnySource.filter((t) => t._src === s);
      h[s] = own.length ? own.filter((t) => t.status === 'PASSED').length / own.length : 1;
    });
    return h;
  }, [baseAnySource, sources]);
  const srcCounts = useMemo(() => {
    const c = {};
    baseAnySource.forEach((t) => { c[t._src] = (c[t._src] || 0) + 1; });
    return c;
  }, [baseAnySource]);
  const srcStatuses = useMemo(() => {
    const c = {};
    baseAnySource.forEach((t) => { const s = (c[t._src] ||= {}); s[t.status] = (s[t.status] || 0) + 1; });
    return c;
  }, [baseAnySource]);
  // Tables in the newest full run of each database started from this page. Pipeline Studio saves
  // one pipeline (studio, or the older PIPE_* names), so it isn't a run of the whole source.
  // availableRuns is newest first.
  const lastRun = useMemo(() => {
    const c = {};
    availableRuns.forEach((r) => {
      if (!r.database || r.studio || /^PIPE_/i.test(r.database)) return;
      const src = sourceOf(r.database);
      if (!(src in c)) c[src] = { tables: r.tables, at: toTime(r.load_date) };
    });
    return c;
  }, [availableRuns]);
  const lastChecked = useMemo(() => allTables.reduce((m, t) => Math.max(m, t._t), 0), [allTables]);
  const rowsCompared = useMemo(() => base.reduce((a, t) => a + t._rs, 0), [base]);
  const worst = useMemo(() => base
    .filter((t) => t.status === 'CRITICAL' || t.status === 'ERROR')
    .sort((a, b) => Math.abs(b._rs - b._rt) - Math.abs(a._rs - a._rt)), [base]);
  const filterOptions = useMemo(() => Object.fromEntries(F_ORDER.map((k) => [k, optionsFor(k, f, allTables, db)])), [f, allTables, db]);
  const activeFilterCount = F_ORDER.reduce((a, k) => a + f[k].length, 0);
  // "Oracle · SQL Server", the source engines in these results, for the filter panel's heading
  const sourceEngines = useMemo(() => uniq(allTables.map((t) => t._engine)).join(' · '), [allTables]);
  const runActive = !!run && run.dbs.some((d) => run.codes[d] === null);

  // ── re-validation ──
  const revalidate = useCallback(async (list) => {
    const todo = list.filter((t) => canRefreshTable(t) === 'active' && !busyRef.current.has(t._key));
    if (!todo.length) {
      if (list.length) toast('info', 'Nothing to re-validate', 'Those tables are already running or have no source connection.');
      return;
    }
    setBusy((b) => new Set([...b, ...todo.map((t) => t._key)]));
    if (todo.length > 1) toast('info', `Re-validating ${todo.length} tables`, 'Results stream in as each one finishes.');

    let passed = 0, warnedN = 0, failed = 0;
    const queue = [...todo];
    const one = async (t) => {
      let result = null, err = null;
      try { result = await onRevalidateTable(t); } catch (e) { err = e; }
      const ok = result?.status === 'PASSED';
      const warned = result?.status === 'WARNING';
      if (ok) passed++; else if (warned) warnedN++; else failed++;
      setBusy((b) => { const n = new Set(b); n.delete(t._key); return n; });
      setFlash((fl) => ({ ...fl, [t._key]: ok ? 'ok' : warned ? 'warn' : 'bad' }));
      setTimeout(() => setFlash((fl) => { const n = { ...fl }; delete n[t._key]; return n; }), 1700);
      if (todo.length === 1) {
        if (err) {
          toast('bad', `Couldn't validate ${t.table_name}`, cleanIssue(err.message || 'Unknown error'));
        } else if (ok) {
          toast('ok', `${t.table_name} passed`, 'Rows, columns, nulls, duplicates and distinct counts all match.');
        } else {
          const issues = result?.validation_issues || [];
          toast(warned ? 'warn' : 'bad', warned ? `${t.table_name} passed with warnings` : `${t.table_name} ${(LABEL[result?.status] || result?.status || 'failed').toLowerCase()}`,
            `${cleanIssue(issues[0] || 'See details for issues.')}${issues.length > 1 ? ` (+${issues.length - 1} more)` : ''}`,
            () => setOpenKey(t._key));
        }
      }
    };
    // three at a time so we don't hammer Oracle; leaving the page stops the queue
    const worker = async () => { while (queue.length && aliveRef.current) await one(queue.shift()); };
    await Promise.all([worker(), worker(), worker()]);
    if (todo.length > 1 && aliveRef.current) toast(failed ? 'bad' : warnedN ? 'warn' : 'ok', 'Re-validation finished', `${passed} passed${warnedN ? ` · ${warnedN} with warnings` : ''} · ${failed} still failing`);
  }, [canRefreshTable, onRevalidateTable, toast, setOpenKey]);

  const revalidateMany = (list, what) => {
    const ok = list.filter((t) => canRefreshTable(t) === 'active');
    if (!ok.length) { toast('info', 'Nothing to re-validate', 'None of these tables have a source connection.'); return; }
    if (ok.length <= 20) { revalidate(ok); return; }
    setAsk({ title: `Re-validate ${fmt(ok.length)} ${what}?`, body: 'Each one runs live source and Snowflake queries.',
      ok: `Re-validate ${fmt(ok.length)}`, run: () => revalidate(ok) });
  };

  // ── export ──
  const exportCsv = (list) => {
    if (!list.length) { toast('info', 'Nothing to export', 'No tables in the current view.'); return; }
    const head = ['source_db', 'pipeline_name', 'pipeline_id', 'source_server', 'source_database', 'source_schema', 'table_name', 'target_database', 'target_schema', 'snowflake_table', 'status', 'source_rows', 'snowflake_rows', 'rows_match', 'last_checked', 'issues'];
    const lines = [head.join(',')].concat(list.map((t) => [
      t._src, t.pipeline_name, t.pipeline_id, t.source_server, t.source_database, t.source_schema, t.table_name, t.target_database, t.target_schema, t.snowflake_table, t.status,
      t._hasRows ? t._rs : '', t._hasRows ? t._rt : '', t._hasRows ? t._match : '', t.Last_Checked, issuesOf(t).join(' | '),
    ].map(csvCell).join(',')));
    const a = document.createElement('a');
    // BOM so Excel reads UTF-8; CRLF per RFC 4180
    a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    a.download = `it_checks_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('ok', 'Export ready', `${fmt(list.length)} rows saved to ${a.download}`);
  };

  // ── selection ──
  const toggleSel = useCallback((key) => setSelected((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; }), []);
  const openRow = useCallback((i, key) => { setFocus(i); setOpenKey(key); }, [setOpenKey]);
  const pageAllOn = rows.length > 0 && rows.every((t) => selected.has(t._key));
  const togglePage = () => setSelected((s) => {
    const n = new Set(s);
    rows.forEach((t) => { if (pageAllOn) n.delete(t._key); else n.add(t._key); });
    return n;
  });

  // ── reload / runs ──
  // Back to all runs; the engine page loads them when ?run= goes. Already there: load again.
  // Same runs again, with a fresh run list (the refresh button, R, Try again).
  const retry = () => onLoadRuns(appliedRuns.length ? appliedRuns : null, true);
  // Back to all runs combined, e.g. after a run finishes. The engine page loads
  // them when ?run= goes; already there, load them again.
  const showAllRuns = () => { setPendingRuns([]); if (appliedRuns.length) setAppliedRuns([]); else onLoadRuns(null); };
  const applyRuns = () => { setPickerOpen(false); setAppliedRuns(pendingRuns); }; // the runs effect does the load
  const runLabel = (r) => (r?.load_date ? new Date(toTime(r.load_date)).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Run');
  const pickerLabel = !appliedRuns.length ? `All runs combined (${availableRuns.length})`
    : appliedRuns.length === 1 ? (() => { const r = availableRuns.find((x) => x.load_date === appliedRuns[0]); return r ? `${runLabel(r)}${r.database ? ` · ${r.database}` : ''}${r.studio ? ' (Pipeline Studio)' : ''}` : '1 run'; })()
      : `${appliedRuns.length} runs combined`;

  const picked = RUN_DBS.filter((d) => runSel[d.id]).map((d) => d.id);
  const selCount = picked.length;
  const allSel = selCount === RUN_DBS.length;
  // Review step: null while picking sources, else { db: { status: loading | ready | error, plan, error, since } }
  const [review, setReview] = useState(null);
  const [reviewOn, setReviewOn] = useState(null);        // the source shown in the review pane
  const [reviewPipe, setReviewPipe] = useState(null);    // and its pipeline, null = all of them
  const [reviewSkip, setReviewSkip] = useState(() => new Set()); // reviewed sources left out of the run
  const reviewClosers = useRef({});
  const stopReviews = useCallback(() => { Object.values(reviewClosers.current).forEach((close) => close()); reviewClosers.current = {}; }, []);
  useEffect(() => stopReviews, [stopReviews]);
  const resetReview = () => { stopReviews(); setReview(null); setReviewOn(null); setReviewPipe(null); setReviewSkip(new Set()); };
  const openRunModal = () => { resetReview(); setRunModal(true); };
  const closeRunModal = useCallback(() => {
    stopReviews(); setReview(null); setReviewOn(null); setReviewPipe(null); setReviewSkip(new Set()); setRunModal(false);
  }, [stopReviews]);
  const backToSources = () => resetReview();
  const reviewOne = (d) => {
    if (d === reviewOn) setReviewPipe(null);
    reviewClosers.current[d]?.();
    const { promise, close } = fetchReview(d, (s) => setReview((r) => (r?.[d]?.status === 'loading'
      ? { ...r, [d]: { ...r[d], steps: { ...r[d].steps, [s.step]: s } } } : r)));
    reviewClosers.current[d] = close;
    setReview((r) => ({ ...(r || {}), [d]: { status: 'loading', since: Date.now() } }));
    promise.then(
      (plan) => setReview((r) => (r?.[d]?.status === 'loading' ? { ...r, [d]: { status: 'ready', plan } } : r)),
      (e) => setReview((r) => (r?.[d]?.status === 'loading' ? { ...r, [d]: { status: 'error', error: e.message } } : r)),
    );
  };
  const startReview = () => {
    stopReviews();
    setReviewSkip(new Set());
    setReviewOn(picked[0]);
    setReviewPipe(null);
    setReview(Object.fromEntries(picked.map((d) => [d, { status: 'loading', since: Date.now() }])));
    picked.forEach(reviewOne);
  };
  const toggleSkip = (d) => setReviewSkip((s) => { const n = new Set(s); if (n.has(d)) n.delete(d); else n.add(d); return n; });
  const reviewed = review ? Object.keys(review).filter((d) => reviewReady(review[d]) && !reviewSkip.has(d)) : [];
  const reviewBusy = review ? Object.values(review).some((r) => r.status === 'loading') : false;
  const reviewTables = reviewed.reduce((n, d) => n + rxSummary(review[d]).tables, 0);
  const reviewNoSf = reviewed.reduce((n, d) => n + rxSummary(review[d]).noSf, 0);
  const reviewUnchecked = reviewed.reduce((n, d) => n + rxSummary(review[d]).unchecked, 0);

  // Keyboard and screen reader care for the run dialog. Focus moves in when it opens, follows the
  // step, stays inside while it's open and goes back to what opened it; a source that finishes its
  // review is announced on its own, instead of the whole pane being read out.
  const rxRef = useRef(null);
  const rxOpener = useRef(null);
  const rxFocus = (sel) => setTimeout(() => rxRef.current?.querySelector(sel)?.focus({ preventScroll: true }), 40);
  useEffect(() => {
    if (runModal) {
      rxOpener.current = document.activeElement;
      rxFocus('.rx-node-s');
      return undefined;
    }
    const back = rxOpener.current;
    rxOpener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
    return undefined;
  }, [runModal]);
  const inReview = !!review;
  useEffect(() => {
    if (!runModal) return;
    rxFocus(inReview ? '.rx-src.on .rx-src-b' : '.rx-node-s');
  }, [inReview]); // eslint-disable-line react-hooks/exhaustive-deps -- only on a step change
  const rxTrap = (e) => {
    if (e.key !== 'Tab') return;
    const els = [...e.currentTarget.querySelectorAll('button, input, a[href], select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && el.getClientRects().length);
    if (!els.length) return;
    const first = els[0], last = els[els.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === e.currentTarget)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const [rxSaid, setRxSaid] = useState('');
  const rxSeen = useRef({});
  useEffect(() => {
    if (!review) { rxSeen.current = {}; return; }
    const said = [];
    Object.entries(review).forEach(([d, r]) => {
      if (rxSeen.current[d] === r.status) return;
      rxSeen.current[d] = r.status;
      const label = RUN_DBS.find((x) => x.id === d)?.label || d;
      const sum = rxSummary(r);
      if (r.status === 'error') said.push(`${label} can't run: ${r.error}`);
      else if (r.status === 'ready') {
        said.push(sum.ready ? `${label} is ready: ${fmt(sum.tables)} table${sum.tables === 1 ? '' : 's'} in ${sum.ready} pipeline${sum.ready === 1 ? '' : 's'}`
          : `${label} has nothing to validate`);
      }
    });
    if (said.length) setRxSaid(said.join('. '));
  }, [review]);
  const startRun = (dbs) => {
    if (!dbs.length) return;
    closeRunModal();
    setRun({ id: ++runSeq.current, dbs, codes: Object.fromEntries(dbs.map((d) => [d, null])), unpublished: [], min: false });
  };
  const onJobDone = useCallback((d, code, published, stopped) => {
    setRun((r) => (r ? { ...r, stopped: r.stopped || stopped, codes: { ...r.codes, [d]: code }, unpublished: published ? r.unpublished : [...r.unpublished, d] } : r));
  }, []);
  const stopRun = () => setAsk({
    title: 'Stop the validation?', body: 'Tables already checked stay as they are; the rest are skipped.',
    ok: 'Stop validation', danger: true, run: stopRunNow,
  });
  const stopRunNow = async () => {
    setRun((r) => (r ? { ...r, stopping: true } : r));
    const live = run.dbs.filter((d) => run.codes[d] === null);
    const res = await Promise.all(live.map((d) => apiFetch(`/api/stop-it-validation?db=${encodeURIComponent(d)}`, { method: 'POST' }).catch(() => null)));
    if (res.some((x) => !x?.ok)) {
      // 404 = still connecting or already finished; let them try again
      toast('bad', "Couldn't stop validation", 'It may still be starting up. Try again in a moment.');
      setRun((r) => (r ? { ...r, stopping: false } : r));
    }
  };

  const histParam = sp.get('history');
  const loadHistory = useCallback(() => {
    setHistData((h) => ({ runs: h?.runs || [], loading: true, error: null }));
    apiJson('/api/it-runs?limit=100')
      .then((runs) => setHistData({ runs: Array.isArray(runs) ? runs : [], loading: false, error: null }))
      .catch((e) => setHistData((h) => ({ runs: h?.runs || [], loading: false, error: e.message || 'Could not load run history' })));
  }, []);
  useEffect(() => { if (histParam && !histData) loadHistory(); }, [histParam, histData, loadHistory]);
  const hist = histParam ? {
    runs: histData?.runs || [], loading: !histData || histData.loading, error: histData?.error,
    selId: histParam !== 'all' ? histParam : null,
    sel: histParam !== 'all' ? (histData?.runs || []).find((r) => String(r.id) === histParam) || null : null,
  } : null;
  const openHistory = () => { loadHistory(); write((p) => p.set('history', 'all'), { push: true }); };
  const pickHistoryRun = (r) => write((p) => p.set('history', String(r.id)), { push: true });
  const historyList = () => write((p) => p.set('history', 'all'));
  const closeHistory = () => write((p) => p.delete('history'));
  // same keyboard care as the run dialog: focus goes in, follows list <-> log, and returns to what opened it
  const histRef = useRef(null);
  const histOpener = useRef(null);
  useEffect(() => {
    if (histParam) {
      if (!histOpener.current) histOpener.current = document.activeElement;
      const h = setTimeout(() => histRef.current?.focus({ preventScroll: true }), 40);
      return () => clearTimeout(h);
    }
    const back = histOpener.current;
    histOpener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
    return undefined;
  }, [histParam]);

  // show runs started by anyone (or by us before a refresh)
  useEffect(() => {
    let alive = true;
    const poll = () => apiJson('/api/it-validation-status').then((st) => {
      if (!alive || !st) return;
      const live = Object.entries(st).filter(([, x]) => x.running).map(([d]) => d);
      if (!live.length) return;
      setRun((r) => {
        const active = r && r.dbs.some((d) => r.codes[d] === null);
        const base = active ? r : { id: ++runSeq.current, dbs: [], codes: {}, unpublished: [], min: true, watch: {}, by: {}, runIds: {} };
        const add = live.filter((d) => !(base.dbs.includes(d) && base.codes[d] === null));
        if (!add.length) return r;
        return {
          ...base,
          dbs: [...base.dbs.filter((d) => !add.includes(d)), ...add],
          codes: { ...base.codes, ...Object.fromEntries(add.map((d) => [d, null])) },
          watch: { ...base.watch, ...Object.fromEntries(add.map((d) => [d, true])) },
          by: { ...base.by, ...Object.fromEntries(add.map((d) => [d, st[d]])) },
          runIds: { ...base.runIds, ...Object.fromEntries(add.map((d) => [d, st[d].run_id])) },
        };
      });
    }).catch(() => {}); // ponytail: status is a nice-to-have; a failed poll just tries again
    poll();
    // ponytail: 5s poll is one indexed read per open tab; push it over SSE if tab count ever makes that matter
    const h = setInterval(() => { if (!document.hidden) poll(); }, 5e3);
    const onVis = () => { if (!document.hidden) poll(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { alive = false; clearInterval(h); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  // pop the dock open and tell the user once every job has finished
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !runActive && run) {
      const bad = run.dbs.filter((d) => run.codes[d] !== 0).length;
      const held = run.unpublished.filter((d) => run.codes[d] === 0).length;
      if (run.stopped) toast('info', 'Validation stopped', 'The run was cancelled before it finished.');
      else if (bad) toast('bad', 'Validation complete', `${bad} of ${run.dbs.length} run${run.dbs.length > 1 ? 's' : ''} failed. Check the log.`);
      else if (held) toast('bad', 'Validation complete', 'Some pipelines failed, so the results were not published to this page. Check the log.');
      else if (!appliedRuns.length) {
        // Looking at all runs combined: pull the new results in straight away.
        toast('ok', 'Validation complete', 'Results saved to Snowflake. Loading the latest results…');
        onLoadRuns(null);
      } else {
        // Looking at picked runs: keep them, but refresh the run list so the new run shows up in the picker.
        toast('ok', 'Validation complete', 'Results saved to Snowflake. Pick "All runs combined" or the new run to see them.');
        onLoadRuns(appliedRuns, true);
      }
      setRun((r) => (r ? { ...r, min: false, stopping: false } : r));
    }
    wasRunning.current = runActive;
  }, [runActive]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── outside clicks close popovers ──
  useEffect(() => {
    const h = (e) => {
      if (!e.target.closest('.ms')) setOpenMs(null);
      if (!e.target.closest('.picker')) setPickerOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  // ── keyboard ──
  const keyRef = useRef(null);
  keyRef.current = (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '') || !!document.activeElement?.isContentEditable;
    // Enter/space on a focused button or checkbox already activates it; don't also open a row
    const onControl = !!document.activeElement?.closest?.('button, [role="checkbox"], a');
    if (e.key === 'Escape') {
      if (typing) {
        if (openMs && document.activeElement.closest('.ms-pop')) setOpenMs(null); // one Esc closes a filter dropdown
        document.activeElement.blur(); return;
      }
      if (ask) { setAsk(null); return; }
      if (hist) { if (hist.selId) historyList(); else closeHistory(); return; } // log → list → closed
      if (runModal) { if (review) backToSources(); else closeRunModal(); return; } // review → pick sources → closed
      if (openKey) { setOpenKey(null); return; }
      if (openMs || pickerOpen) { setOpenMs(null); setPickerOpen(false); return; }
      if (selected.size) setSelected(new Set());
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey || runModal || hist) return;
    const move = (d) => {
      e.preventDefault();
      const nf = Math.max(0, Math.min(rows.length - 1, focus + d));
      setFocus(nf);
      if (openKey && rows[nf]) setOpenKey(rows[nf]._key);
    };
    if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); }
    else if (e.key === 'j' || e.key === 'ArrowDown') move(1);
    else if (e.key === 'k' || e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Enter' && !onControl && rows[focus]) setOpenKey(rows[focus]._key);
    else if (e.key === 'x' && rows[focus]) toggleSel(rows[focus]._key);
    else if (e.key === 'v') {
      const t = openKey ? byKey.get(openKey) : rows[focus];
      if (t && canRun) revalidate([t]);
    } else if (e.key === 'r' && !isLoading) retry();
    else if (e.key === 'ArrowRight' && !openKey) { setPage(Math.min(pages, curPage + 1)); setFocus(-1); }
    else if (e.key === 'ArrowLeft' && !openKey) { setPage(Math.max(1, curPage - 1)); setFocus(-1); }
  };
  useEffect(() => {
    const h = (e) => keyRef.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // keep the focused row in view
  useEffect(() => {
    if (focus < 0) return;
    document.querySelector(`.itc tr[data-row="${focus}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  // tick so "5m ago" stays honest
  const [, setNow] = useState(0);
  useEffect(() => { const h = setInterval(() => setNow((n) => n + 1), 60e3); return () => clearInterval(h); }, []);

  // ── table map ──
  const groups = useMemo(() => {
    const g = {};
    allTables.forEach((t) => { (g[`${t._src} · ${t.source_schema}`] ||= []).push(t); });
    return Object.entries(g).sort(([a], [b]) => a.localeCompare(b));
  }, [allTables]);

  const openTable = openKey ? byKey.get(openKey) : null;
  const lastOpen = useRef(null);
  if (openTable) lastOpen.current = openTable;
  const drawerTable = openTable || lastOpen.current;
  const sortTh = (key, label, cls = '') => (
    <th className={`sort ${cls}${sort.key === key ? ' sorted' : ''}${sort.key === key && sort.dir === 'desc' ? ' desc' : ''}`}
      onClick={() => { setSort((s) => ({ key, dir: s.key === key && s.dir === 'asc' ? 'desc' : 'asc' })); setPage(1); }}>
      {label}<span className="arr"><Arrow dir="asc" /></span>
    </th>
  );

  // filter chips
  const chips = [];
  if (statusKey !== 'ALL') chips.push(['status', 'Status', TILE_NAME[statusKey]]);
  if (db !== 'all') chips.push(['db', 'Source', db]);
  F_ORDER.forEach((k) => f[k].forEach((v) => chips.push([k, F_DEFS[k].chip, v])));
  if (q) chips.push(['q', 'Search', `"${q}"`]);
  const dropChip = (k, v) => {
    if (k === 'status') setStatusKey('ALL');
    else if (k === 'db') setDb('all');
    else if (k === 'q') { setQ(''); }
    else setFilter(k, f[k].filter((x) => x !== v));
    setPage(1);
  };

  const failingRefreshable = useMemo(() => base.filter((t) => t.status !== 'PASSED' && canRefreshTable(t) === 'active'), [base, canRefreshTable]);
  // What the re-validate button says. "Nothing failing" only when nothing is; failing
  // tables that can't be re-validated from here (HAQ, Lift, no connection) say so.
  const revalidateCta = useMemo(() => {
    const n = failingRefreshable.length;
    const blocked = failing - n;
    if (!failing) return { label: 'Nothing failing' };
    if (!n) {
      const why = [...new Set(base.filter((t) => t.status !== 'PASSED').map((t) => refreshBlocked(t, canRefreshTable(t))).filter(Boolean))];
      return { label: `Re-validate ${fmt(failing)} failing`, tip: why.length === 1 ? why[0] : `These can't be re-validated here: ${why.join('; ')}` };
    }
    return { label: `Re-validate ${fmt(n)} failing`, tip: blocked > 0 ? `${fmt(blocked)} other failing table${blocked > 1 ? 's' : ''} can't be re-validated here` : undefined };
  }, [failing, failingRefreshable, base, canRefreshTable]);
  const selectedTables = useMemo(() => [...selected].map((k) => byKey.get(k)).filter(Boolean), [selected, byKey]);
  const sfDbs = useMemo(() => new Set(base.map((t) => t.target_database)).size, [base]);
  const sfRows = useMemo(() => base.reduce((a, t) => a + t._rt, 0), [base]);
  const pagerNums = (() => {
    if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
    const out = [1];
    const a = Math.max(2, curPage - 1), b = Math.min(pages - 1, curPage + 1);
    if (a > 2) out.push('…a');
    for (let i = a; i <= b; i++) out.push(i);
    if (b < pages - 1) out.push('…b');
    out.push(pages);
    return out;
  })();
  const colFilter = [...new Set([...f.srcCol, ...f.tgtCol])];
  // src / tgt slots fit the widest *rounded* count on the page (what's on screen), so the pair stays tight.
  // The column still reserves room for the exact pair, so hovering a row doesn't shift the table.
  const rowSlot = `${Math.max(2, ...rows.map((t) => compact(Math.max(t._rs, t._rt)).length))}ch`;
  const rowExact = `${2 * Math.max(2, ...rows.map((t) => fmt(Math.max(t._rs, t._rt)).length)) + 3}ch`;

  // While the page scrolls: rows sliding under a still mouse don't fire their
  // hover effects, and the background drift holds still. Both would repaint
  // on every scroll frame, which a GPU-less Cloud PC can't keep up with.
  // A class on the scroller, not state, so scrolling never re-renders.
  const scrollRef = useRef(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const root = el.parentElement;
    let t = 0;
    const onScroll = () => {
      if (!t) root.classList.add('is-scrolling');
      clearTimeout(t);
      t = setTimeout(() => { t = 0; root.classList.remove('is-scrolling'); }, 160);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); clearTimeout(t); root.classList.remove('is-scrolling'); };
  }, []);

  // While the drawer, a modal or run history is open (and while it slides away)
  // the page sits above the header bar, so the scrim covers the bar's buttons too.
  const overlayOpen = !!(openTable || runModal || hist || ask);
  const [layerUp, setLayerUp] = useState(false);
  useEffect(() => {
    if (overlayOpen) { setLayerUp(true); return undefined; }
    const t = setTimeout(() => setLayerUp(false), 400);
    return () => clearTimeout(t);
  }, [overlayOpen]);

  const runFooterDone = run && !runActive;
  const runBad = run ? run.dbs.filter((d) => run.codes[d] !== null && run.codes[d] !== 0).length : 0;

  return (
    <div className={`itc${compactRows ? ' compact' : ''}${selected.size || run ? ' has-float' : ''}${layerUp ? ' layer-up' : ''}`}>
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: SPRITE }} />
      <div className="itc-bg" />
      <HoverTips />

      <div className="scroll" ref={scrollRef}>
        {/* ── header: lives in the portal's breadcrumb bar, no second bar here ── */}
        <BreadcrumbSlot at="lead">
          <div className="itc itc-bar">
            <span className={`live${busy.size || runActive || isLoading ? ' running' : loadError && !isLoading ? ' bad' : ''}`}>
              <i /><span>{runActive ? 'Validation running' : isLoading ? 'Loading results' : busy.size ? `Validating ${busy.size} table${busy.size > 1 ? 's' : ''}` : loadError ? "Couldn't load" : 'Up to date'}</span>
            </span>
            <span className="bar-sub">Source → Snowflake</span>
          </div>
        </BreadcrumbSlot>
        <BreadcrumbSlot at="end">
          <div className="itc itc-bar">
            <HoverTips />
            <div className="actions">
              {availableRuns.length > 0 && (
                <div className="picker">
                  <button type="button" className="btn" onClick={() => { if (!pickerOpen) setPendingRuns(appliedRuns); setPickerOpen((o) => !o); }}>
                    <Ico n="clock" /><span className="lbl" data-tip={pickerLabel}>{pickerLabel}</span><Ico n="down" style={{ width: 14, height: 14 }} />
                  </button>
                  {pickerOpen && (
                    <div className="pop">
                      <div className="pop-head">Validation runs</div>
                      <div className="run-list">
                        <button type="button" className={`run-item${!pendingRuns.length ? ' on' : ''}`} aria-pressed={!pendingRuns.length} onClick={() => setPendingRuns([])}>
                          <Tick on={!pendingRuns.length} />
                          <span className="meta"><span className="t">All runs combined</span><span className="s">{availableRuns.length} runs merged · newest result wins</span></span>
                        </button>
                        {availableRuns.map((r, i) => {
                          const on = pendingRuns.includes(r.load_date);
                          return (
                            <button type="button" key={r.load_date || i} className={`run-item${on ? ' on' : ''}`} aria-pressed={on}
                              onClick={() => setPendingRuns((p) => (p.includes(r.load_date) ? p.filter((d) => d !== r.load_date) : [...p, r.load_date]))}>
                              <Tick on={on} />
                              <span className="meta">
                                <span className="t">{runLabel(r)}{i === 0 && <em> · latest</em>}</span>
                                <span className="s">
                                  {r.database || 'Run'}{r.studio && <span className="run-studio" data-tip={r.pipeline ? `Pipeline Studio: ${r.pipeline}` : 'Saved from Pipeline Studio'}>Pipeline Studio</span>} · {ago(toTime(r.load_date))}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="pop-foot">
                        <span>{!pendingRuns.length ? 'All runs' : `${pendingRuns.length} run${pendingRuns.length > 1 ? 's' : ''} selected`}</span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button type="button" className="btn sm ghost" onClick={() => setPendingRuns([])}>Reset</button>
                          <button type="button" className="btn sm primary" onClick={applyRuns}>Apply</button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
              <button type="button" className="btn icon" onClick={retry} disabled={isLoading} data-tip="Reload results (R)" aria-label="Reload results">
                <Ico n="refresh" className={isLoading || runsLoading ? 'spin' : ''} />
              </button>
              <button type="button" className="btn icon" onClick={() => exportCsv(visible)} disabled={booting} data-tip="Export current view (CSV)" aria-label="Export CSV">
                <Ico n="download" />
              </button>
              {canSwitch && (
                <button type="button" className="btn" onClick={onSwitch} disabled={runActive}
                  data-tip={runActive ? 'Wait for the run to finish' : undefined}>
                  <Ico n="swap" /><span className="lbl-hide">Switch check</span>
                </button>
              )}
            </div>
          </div>
        </BreadcrumbSlot>

        <main className="page">
          {/* ── hero ── */}
          <section className="stage reveal">
            {/* the summary line spans the whole hero, so it stays on one line when there's room */}
            {bootFailed ? <div className="eyebrow"><span>No results loaded</span></div> : booting ? <div className="eyebrow"><span className="sk" style={{ width: 260 }} /></div> : (
              <div className="eyebrow">
                <span>{runsMerged > 1 ? `${runsMerged} runs merged` : 'Single run'}</span>
                {oldestDate && newestDate && runsMerged > 1 && (<><span className="dotsep" /><span>{shortDate(oldestDate)} → {shortDate(newestDate)}</span></>)}
                {!(runsMerged > 1) && reportData?.report_metadata?.generated_timestamp && (<><span className="dotsep" /><span>{stamp(toTime(reportData.report_metadata.generated_timestamp))}</span></>)}
                {lastChecked > 0 && <><span className="dotsep" /><span>last validated {ago(lastChecked)}</span></>}
                <span className="dotsep" /><span>{compact(rowsCompared)} rows compared</span>
              </div>
            )}
            {booting ? (
              <div>
                {bootFailed ? (
                  <>
                    <h2 className="headline">Couldn&apos;t load<br /><span className="grad warn">the results.</span></h2>
                    <p className="lede" role="alert">{loadError}</p>
                  </>
                ) : (
                  <>
                    <h2 className="headline" aria-busy="true">
                      <span className="sk sk-h" style={{ width: '82%' }} /><br />
                      <span className="sk sk-h red" style={{ width: '64%' }} />
                    </h2>
                    <p className="lede"><span className="sk" style={{ width: '90%' }} /><br /><span className="sk" style={{ width: '60%' }} /></p>
                    <div className="spectrum"><div className="spectrum-bar sk-bar" /></div>
                  </>
                )}
                <div className="cta">
                  {bootFailed && <button type="button" className="btn primary xl" onClick={retry}><Ico n="refresh" />Try again</button>}
                  {bootFailed && appliedRuns.length > 0 && <button type="button" className="btn xl" onClick={showAllRuns}><Ico n="clock" />Show all runs</button>}
                  {!bootFailed && canRun && <button type="button" className="btn primary xl" onClick={openRunModal}><Ico n="play" />Run validation</button>}
                </div>
              </div>
            ) : (
            <div>
              <h2 className="headline">
                <CountText n={total} /> table{total === 1 ? '' : 's'} watched.<br />
                <span className={`grad${pct < 80 ? ' warn' : ''}`}>
                  {!allTables.length ? 'No results yet.' : !total ? 'Nothing in view.' : failing === 0 ? 'All in perfect sync.' : `${fmt(counts.PASSED)} in perfect sync.`}
                </span>
              </h2>
              <p className="lede">
                {!allTables.length ? 'Run a validation to compare your source tables with Snowflake.'
                  : !total ? 'Loosen a filter to bring tables back into view.'
                  : failing === 0 ? 'Every source table matches Snowflake on rows, columns, nulls, duplicates and distinct counts.'
                    : <><b>{fmt(failing)} table{failing > 1 ? 's' : ''}</b> {failing > 1 ? 'need' : 'needs'} attention: {counts.CRITICAL} critical, {counts.WARNING} with warnings, {counts.ERROR} erroring, {counts.FAULTY} faulty and {counts.MISSING} missing or timed out.</>}
              </p>
              <Spectrum counts={counts} total={total} onPick={pickStatus} />
              <div className="cta">
                {canRun && (
                  <>
                    <button type="button" className="btn primary xl" onClick={() => (runActive ? setRun((r) => ({ ...r, min: false })) : openRunModal())}>
                      {runActive ? <><Ico n="refresh" className="spin" />Running…</> : <><Ico n="play" />Run validation</>}
                    </button>
                    <button type="button" className="btn xl" disabled={!failingRefreshable.length} data-tip={revalidateCta.tip}
                      onClick={() => revalidateMany(failingRefreshable, 'failing tables')}>
                      <Ico n="refresh" /><span>{revalidateCta.label}</span>
                    </button>
                  </>
                )}
                <button type="button" className="btn xl" onClick={openHistory}><Ico n="clock" />Run history</button>
              </div>
            </div>
            )}
            <FlowZone sources={sources} health={health} srcCounts={srcCounts} activeDb={db} onPickDb={setDb}
              sfSub={bootFailed ? 'Not reachable' : booting ? 'Connecting…' : `${sfDbs} database${sfDbs === 1 ? '' : 's'} · ${compact(sfRows)} rows`}>
              <Orb counts={counts} total={total} pct={pct} loading={booting && !bootFailed} failed={bootFailed} />
            </FlowZone>
          </section>

          {/* ── tiles ── */}
          <div className="tiles">
            {TILES.map((d, i) => (
              <div key={d.k} style={{ display: 'contents', '--d': `${120 + i * 60}ms` }}>
                <Tile def={d} n={counts[d.k]} total={total} active={statusKey === d.k} onClick={() => pickStatus(d.k)} loading={booting && !bootFailed} failed={bootFailed} />
              </div>
            ))}
          </div>

          {/* ── attention ── */}
          {worst.length > 0 && (
            <div className="attention reveal" style={{ '--d': '250ms' }}>
              <div className="dot"><Ico n="alert" /></div>
              <div className="txt"><b>{fmt(worst.length)} table{worst.length > 1 ? 's are' : ' is'}</b> critical or erroring. Largest drift first:</div>
              <div className="chips">
                {worst.slice(0, 4).map((t) => <button type="button" key={t._key} className="mini-chip" onClick={() => setOpenKey(t._key)}>{t.table_name}</button>)}
              </div>
              {canRun && (
                <button type="button" className="btn sm" onClick={() => revalidateMany(worst, 'critical / erroring tables')}>
                  <Ico n="refresh" />Re-validate all {fmt(worst.length)}
                </button>
              )}
            </div>
          )}

          <div className="gap" />

          {/* ── table map ── */}
          {booting && (
            <section className="card reveal" style={{ '--d': '350ms' }} aria-busy="true">
              <div className="map-head"><div><h3>Table map</h3><p>{bootFailed ? 'Nothing to show yet.' : 'Loading tables…'}</p></div></div>
              <div className="map">
                {[120, 40].map((n, gi) => (
                  <div className={`mg${gi === 0 ? ' wide' : ''}`} key={gi}>
                    <div className="mg-head"><span className="sk" style={{ width: 70 }} /><span className="sk" style={{ width: 120 }} /></div>
                    <div className="cells">{Array.from({ length: n }, (_, i) => <span key={i} className="cell sk-cell" style={{ animationDelay: `${(i % 24) * 40}ms` }} />)}</div>
                  </div>
                ))}
              </div>
            </section>
          )}
          {allTables.length > 0 && (
            <section className="card reveal" style={{ '--d': '350ms' }}>
              <div className="map-head">
                <div><h3>Table map</h3><p>{db === 'all' ? 'Every table at a glance.' : `Showing ${db}.`} Hover to peek, click to open.</p></div>
                <span className="sp" />
                <div className="legend">
                  <span><i style={{ background: 'var(--green-light)' }} />Passed</span>
                  <span><i style={{ background: 'var(--red)' }} />Critical</span>
                  <span><i style={{ background: 'var(--warn)' }} />Warning</span>
                  <span><i className="FAULTY" />Faulty</span>
                  <span><i style={{ background: 'var(--violet)' }} />Error</span>
                  <span><i style={{ background: 'var(--slate-light)' }} />Not found</span>
                </div>
              </div>
              <TableMap groups={groups} visibleKeys={visibleKeys} busy={busy} openKey={openKey} onOpen={setOpenKey} activeDb={mapDb} onPickDb={setDb} />
            </section>
          )}

          <div className="gap" />

          {colFilter.length > 0 && <ColumnDetails tables={base} columns={colFilter} />}

          {/* ── results ── */}
          <section className="card reveal" style={{ '--d': '450ms', scrollMarginTop: 80 }} ref={resultsRef}>
            <div className="toolbar">
              <div className="search">
                <Ico n="search" />
                <SearchInput inputRef={searchRef} value={q} onSearch={onSearch} />
              </div>
              {sources.length > 1 && (
                <div className="seg-ctl">
                  <button type="button" className={db === 'all' ? 'on' : ''} onClick={() => setDb('all')}>All sources</button>
                  {sources.map((s) => <button type="button" key={s} className={db === s ? 'on' : ''} onClick={() => setDb(s)}>{s}</button>)}
                </div>
              )}
              <button type="button" className="btn" onClick={() => setFiltersOpen((o) => !o)} aria-expanded={filtersOpen}>
                <Ico n="filter" />Filters{activeFilterCount > 0 && <span className="badge-count">{activeFilterCount}</span>}
              </button>
              <div className="seg-ctl">
                <button type="button" className={!compactRows ? 'on' : ''} onClick={() => setCompactRows(false)} data-tip="Comfortable" aria-label="Comfortable rows"><Ico n="rows" /></button>
                <button type="button" className={compactRows ? 'on' : ''} onClick={() => setCompactRows(true)} data-tip="Compact" aria-label="Compact rows"><Ico n="rows2" /></button>
              </div>
            </div>

            <div className={`filters${filtersOpen ? ' open' : ''}`}>
              <div>
                <div className="filters-inner">
                  {F_SIDES.map(([side, keys], gi) => {
                    const other = F_SIDES[1 - gi][1];
                    const narrowed = other.some((k) => f[k].length > 0);
                    return (
                      <React.Fragment key={side}>
                        {gi === 1 && <div className="flow-arrow"><Ico n="arrow" style={{ width: 22, height: 22 }} /></div>}
                        <div className="fgroup">
                          <h4>
                            {side === 'src'
                              ? <><span className="pill" style={{ background: 'var(--blue-soft)', color: 'var(--blue)' }}>SOURCE</span>{sourceEngines || 'Source'}</>
                              : <><span className="pill" style={{ background: 'var(--red-soft)', color: 'var(--red-ink)' }}>TARGET</span>Snowflake</>}
                            {narrowed && <span className="hint-pill">Narrowed by {side === 'src' ? 'Snowflake' : 'source'} picks</span>}
                          </h4>
                          <div className="fgrid">
                            {keys.map((k) => {
                              const def = F_DEFS[k];
                              const blocked = def.needs && !f[def.needs].length;
                              return (
                                <MultiSelect key={k} id={k} label={def.label} selected={f[k]}
                                  options={blocked ? [] : filterOptions[k]}
                                  onChange={(v) => setFilter(k, v)} disabled={blocked}
                                  blockedText={blocked ? `Pick ${F_DEFS[def.needs].label.toLowerCase()} first` : ''}
                                  open={openMs === k} setOpen={setOpenMs} />
                              );
                            })}
                          </div>
                        </div>
                      </React.Fragment>
                    );
                  })}
                  {activeFilterCount > 0 && (
                    <div className="filters-foot">
                      <span>{fmt(base.length)} table{base.length === 1 ? '' : 's'} match{base.length === 1 ? 'es' : ''}</span>
                      <button type="button" className="chip-clear" onClick={() => { setF(EMPTY_F); setPage(1); }}>Clear filters</button>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {chips.length > 0 && (
              <div className="active-chips">
                {chips.map(([k, l, v]) => (
                  <span className="chip" key={`${k}:${v}`}><em>{l}</em>{v}
                    <button type="button" onClick={() => dropChip(k, v)} aria-label={`Remove ${l} ${v}`}><Ico n="x" /></button>
                  </span>
                ))}
                <button type="button" className="chip-clear" onClick={clearAll}>Clear all</button>
              </div>
            )}

            <div className="table-wrap">
              <table className="itc-grid" style={{ '--row-slot': rowSlot, '--row-exact': rowExact }}>
                <thead>
                  <tr>
                    <th className="chk"><Tick on={pageAllOn} onClick={togglePage} label="Select page" /></th>
                    {sortTh('table_name', 'Source table')}
                    <th className="arrow-col" />
                    {sortTh('snowflake_table', 'Snowflake table')}
                    {sortTh('status', 'Status')}
                    {sortTh('rows', 'Rows (src / tgt)', 'r')}
                    {sortTh('drift', 'Row drift', 'c')}
                    {sortTh('checked', 'Last validated')}
                    <th className="r" />
                  </tr>
                </thead>
                <tbody>
                  {(isLoading || booting) && !bootFailed ? Array.from({ length: 8 }, (_, i) => (
                    <tr className="skel" key={i}>{Array.from({ length: 9 }, (__, j) => <td key={j}><div /></td>)}</tr>
                  )) : rows.map((t, i) => (
                    <Row key={t._key} t={t} i={i} sel={selected.has(t._key)} focused={focus === i} flash={flash[t._key]}
                      isBusy={busy.has(t._key)} refresh={canRefreshTable(t)} srcIdx={sources.indexOf(t._src)}
                      onOpen={openRow} onToggle={toggleSel} onRevalidate={revalidate} />
                  ))}
                </tbody>
              </table>
            </div>

            {bootFailed && (
              <div className="empty">
                <div className="art bad"><Ico n="alert" /></div>
                <h3>No results to show</h3>
                <p>They&apos;ll appear here once they load. See the message at the top of the page.</p>
              </div>
            )}
            {!isLoading && !booting && !listView.length && (
              <div className="empty">
                <div className="art"><Ico n="search" /></div>
                <h3>{q ? `Nothing matches "${q}"` : 'No tables in this view'}</h3>
                <p>{chips.length ? 'Try loosening a filter or clearing the search.' : 'Run a validation to populate results.'}</p>
                {chips.length > 0 && <button type="button" className="btn" onClick={clearAll}>Clear all filters</button>}
              </div>
            )}

            <div className="table-foot">
              <div>{listView.length > 0 && <>Showing <b>{fmt(start + 1)}–{fmt(Math.min(start + size, listView.length))}</b> of <b>{fmt(listView.length)}</b> table{listView.length === 1 ? '' : 's'}</>}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <select className="pgsize" value={size} onChange={(e) => { setSize(+e.target.value); setPage(1); }} aria-label="Rows per page">
                  {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} / page</option>)}
                </select>
                <div className="pager">
                  <button type="button" disabled={curPage === 1} onClick={() => { setPage(curPage - 1); setFocus(-1); }} aria-label="Previous page"><Ico n="left" /></button>
                  {pagerNums.map((p) => (typeof p === 'string'
                    ? <button type="button" key={p} disabled>…</button>
                    : <button type="button" key={p} className={p === curPage ? 'on' : ''} onClick={() => { setPage(p); setFocus(-1); }}>{p}</button>))}
                  <button type="button" disabled={curPage === pages} onClick={() => { setPage(curPage + 1); setFocus(-1); }} aria-label="Next page"><Ico n="right" /></button>
                </div>
              </div>
            </div>
          </section>

          <div className="hint">
            <span><span className="kbd">/</span> search</span>
            <span><span className="kbd">J</span><span className="kbd">K</span> move</span>
            <span><span className="kbd">Enter</span> open</span>
            <span><span className="kbd">X</span> select</span>
            {canRun && <span><span className="kbd">V</span> re-validate</span>}
            <span><span className="kbd">←</span><span className="kbd">→</span> page</span>
            <span><span className="kbd">Esc</span> close</span>
          </div>
        </main>
      </div>


      {/* ── bulk bar ── */}
      <div className={`bulk${selected.size ? ' show' : ''}`}>
        <span><b>{selected.size}</b> selected</span>
        {canRun && (
          <button type="button" className="btn sm primary" onClick={() => { const list = selectedTables; setSelected(new Set()); revalidateMany(list, 'selected tables'); }}>
            <Ico n="refresh" /><span className="lbl-hide">Re-validate</span>
          </button>
        )}
        <button type="button" className="btn sm" onClick={() => exportCsv(selectedTables)}><Ico n="download" /><span className="lbl-hide">Export</span></button>
        <button type="button" className="btn sm icon" onClick={() => setSelected(new Set())} aria-label="Clear selection"><Ico n="x" /></button>
      </div>

      {/* ── drawer ── */}
      <div className={`scrim${runModal ? ' frost' : ''}${openTable || runModal || hist || ask ? ' show' : ''}`} onClick={() => { if (ask) { setAsk(null); return; } setOpenKey(null); if (runModal) closeRunModal(); if (hist) closeHistory(); }} />
      <aside className={`drawer${openTable ? ' show' : ''}`} aria-hidden={!openTable} inert={!openTable}>
        {drawerTable && (
          <Drawer t={drawerTable} tab={tab} setTab={setTab} busy={busy.has(drawerTable._key)} canRefresh={canRefreshTable(drawerTable)}
            onClose={() => setOpenKey(null)} onRevalidate={revalidate}
            onCopy={(name) => {
              // clipboard API is missing on plain http and can be denied; don't claim success then
              Promise.resolve(navigator.clipboard ? navigator.clipboard.writeText(name) : Promise.reject())
                .then(() => toast('info', 'Copied', name), () => toast('bad', "Couldn't copy", name));
            }} />
        )}
      </aside>

      {/* ── run: pick sources → review → start ── */}
      <div className="modal-wrap">
        <div ref={rxRef} className={`modal rx${review ? ' rx-wide' : ''}${runModal ? ' show' : ''}`} role="dialog" aria-modal="true" aria-hidden={!runModal} inert={!runModal}
          aria-labelledby="rx-title" aria-describedby="rx-desc" onKeyDown={rxTrap}>
          <div className="rx-sr" aria-live="polite" role="status">{runModal ? rxSaid : ''}</div>
          <div className={`rx-head${review ? ' back' : ''}`}>
            {review
              ? <button type="button" className="btn sm icon ghost" onClick={backToSources} aria-label="Back to sources"><Ico n="left" /></button>
              : null}
            <div className="rx-title">
              <h3 id="rx-title">{review ? 'Review what will be validated' : 'Run IT validation'}</h3>
              <p id="rx-desc">{review ? 'Nothing is compared yet. Check the tables, then start.'
                : 'Pick the sources to compare against Snowflake. Runs on the server in the background, so you can keep working or close the page.'}</p>
            </div>
            {review
              ? <RxSteps at={1} go={[backToSources, null, reviewed.length ? () => startRun(reviewed) : null]}
                  tip={['Back to picking sources', undefined, reviewed.length ? 'Start the validation' : reviewBusy ? 'Waiting for the review' : 'Nothing here can run']} />
              : <RxSteps at={0} go={[null, selCount ? startReview : null, null]}
                  tip={[undefined, selCount ? 'Review the tables' : 'Pick a source first', 'Review the tables first']} />}
            <button type="button" className="btn sm icon ghost" onClick={closeRunModal} aria-label="Close"><Ico n="x" /></button>
          </div>
          {review ? (
            <div className="rx-review">
              <RxSide review={review} active={reviewOn} onPick={setReviewOn} pipe={reviewPipe} onPipe={setReviewPipe} skip={reviewSkip} onSkip={toggleSkip} />
              {reviewOn && review[reviewOn] && (
                <RxPane key={reviewOn} label={RUN_DBS.find((x) => x.id === reviewOn)?.label || reviewOn} r={review[reviewOn]} pipe={reviewPipe}
                  onRetry={() => reviewOne(reviewOn)} />
              )}
            </div>
          ) : (
            <div className="rx-body">
              <RxStage active={runModal} sel={runSel} onToggle={(id) => setRunSel((s) => ({ ...s, [id]: !s[id] }))} last={lastRun} health={health} counts={srcCounts} statuses={srcStatuses} />
            </div>
          )}
          <div className="rx-foot">
            {review ? (
              <>
                <span className="rx-sum">
                  {reviewed.length
                    ? <><b>{reviewed.map((d) => RUN_DBS.find((x) => x.id === d)?.label || d).join(' + ')}</b> · {rxN(reviewTables, 'table')}{reviewNoSf > 0 && <span>. {fmt(reviewNoSf)} not in Snowflake, reported as Not found</span>}{reviewUnchecked > 0 && <span>. {fmt(reviewUnchecked)} not checked</span>}</>
                    : reviewBusy ? 'Waiting for the review…' : 'Nothing selected can run.'}
                </span>
                <button type="button" className="btn" onClick={backToSources}>Back</button>
                <button type="button" className="btn primary rx-go" disabled={!reviewed.length} onClick={() => startRun(reviewed)}
                  data-tip={reviewBusy && !reviewed.length ? 'Waiting for the review' : undefined}>
                  <Ico n="play" />{reviewed.length > 1 ? `Start ${reviewed.length} side by side` : 'Start validation'}
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn" onClick={closeRunModal}>Cancel</button>
                <button type="button" className="btn ghost" onClick={() => setRunSel(() => Object.fromEntries(RUN_DBS.map((d) => [d.id, !allSel])))}>
                  {allSel ? 'Clear' : 'Select all'}
                </button>
                <span className="rx-note">{selCount > 1 ? `${selCount} sources run side by side.` : 'Pick more than one and they run side by side.'}</span>
                <button type="button" className="btn ghost" disabled={!selCount} onClick={() => startRun(picked)}
                  data-tip="Skip the review and run now">Start without review</button>
                <button type="button" className="btn primary rx-go" disabled={!selCount} onClick={startReview}>
                  <Ico n="search" />Review tables
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* ── run history ── */}
      <div className="modal-wrap">
        <div ref={histRef} tabIndex={-1} className={`modal wide${hist ? ' show' : ''}`} role="dialog" aria-modal="true" aria-labelledby="hist-title" aria-hidden={!hist} inert={!hist} onKeyDown={rxTrap}>
          <div className="modal-head">
            {hist?.selId && <button type="button" className="btn sm icon ghost" onClick={historyList} aria-label="Back to all runs"><Ico n="left" /></button>}
            <div style={{ flex: 1, minWidth: 0 }}>
              <h3 id="hist-title">{hist?.sel ? `${RUN_DBS.find((x) => x.id === hist.sel.db)?.label || hist.sel.db} run log` : 'Run history'}</h3>
              <p>{hist?.sel ? `Started by ${cleanName(hist.sel.started_by)}${hist.sel.started_by_email ? ` (${hist.sel.started_by_email})` : ''} · ${runStamp(hist.sel.started_at)}${hist.sel.finished_at ? ` → ${runStamp(hist.sel.finished_at)}` : ''} · ${hist.sel.host}` : 'Every IT validation run, from any server. Click one to see its log.'}</p>
            </div>
            {hist?.sel ? (
              <button type="button" className="btn sm" aria-label="Download log" onClick={() => downloadFile(`/api/it-runs/${hist.sel.id}/log.txt`, 'it_validation_log.txt').catch(() => toast('bad', "Couldn't download log"))}>
                <Ico n="download" /><span className="lbl-hide">Download</span>
              </button>
            ) : (
              <button type="button" className="btn sm icon ghost" onClick={loadHistory} disabled={hist?.loading} aria-label="Refresh"><Ico n="refresh" className={hist?.loading ? 'spin' : ''} /></button>
            )}
            <button type="button" className="btn sm icon ghost" onClick={closeHistory} aria-label="Close"><Ico n="x" /></button>
          </div>
          <div className="modal-body hist">
            {hist?.sel ? (
              <RunJob key={hist.sel.id} db={hist.sel.db} runId={hist.sel.id} watch openLog onDone={() => {}} />
            ) : hist?.error ? (
              <div className="state-msg bad"><Ico n="alert" /><div><b>Couldn&apos;t load run history.</b> {hist.error}</div>
                <button type="button" className="btn sm" onClick={loadHistory}><Ico n="refresh" />Try again</button></div>
            ) : hist?.loading ? (
              <div className="hist-sk">{Array.from({ length: 6 }, (_, i) => <span key={i} className="sk" />)}</div>
            ) : hist?.selId ? (
              <div className="state-msg"><Ico n="search" /><div><b>That run isn&apos;t in the last 100.</b> It may be older, or the link is wrong.</div>
                <button type="button" className="btn sm" onClick={historyList}>See all runs</button></div>
            ) : !hist?.runs.length ? (
              <div className="state-msg"><Ico n="clock" /><div><b>No runs yet.</b> Runs started from this page show up here.</div></div>
            ) : (
              <table className="hist-t">
                <colgroup><col style={{ width: '12%' }} /><col style={{ width: '17%' }} /><col /><col style={{ width: '15%' }} /><col style={{ width: '15%' }} /><col style={{ width: '10%' }} /></colgroup>
                <thead><tr><th>Database</th><th>Status</th><th>Started by</th><th>Started</th><th>Finished</th><th className="r">Duration</th></tr></thead>
                <tbody>
                  {hist.runs.map((h) => (
                    <tr key={h.id} tabIndex={0} onClick={() => pickHistoryRun(h)}
                      onKeyDown={(e) => { if (e.key === 'Enter') pickHistoryRun(h); }}>
                      <td>{RUN_DBS.find((x) => x.id === h.db)?.label || h.db}</td>
                      <td>
                        <span className={`hs ${h.status}`}>{h.status}</span>
                        {h.status === 'stopped' && h.stop_requested_by && cleanName(h.stop_requested_by) !== cleanName(h.started_by) && <small>by {cleanName(h.stop_requested_by)}</small>}
                      </td>
                      <td>
                        <div className="who">{cleanName(h.started_by)}</div>
                        {h.started_by_email && <small>{h.started_by_email}</small>}
                      </td>
                      <td className="nw">{runStamp(h.started_at)}</td>
                      <td className="nw">{h.finished_at ? runStamp(h.finished_at) : <span className="muted-t">Running…</span>}</td>
                      <td className="r nw">{dur(h.seconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* ── confirm (in place of the browser's own dialog) ── */}
      <div className="modal-wrap ask-wrap">
        <div className={`modal ask${ask ? ' show' : ''}`} role="alertdialog" aria-modal="true" aria-hidden={!ask} inert={!ask}
          aria-labelledby="itc-ask-t" aria-describedby="itc-ask-b">
          <div className="modal-head">
            <div style={{ flex: 1 }}><h3 id="itc-ask-t">{ask?.title}</h3><p id="itc-ask-b">{ask?.body}</p></div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={() => setAsk(null)}>Cancel</button>
            <button type="button" className={`btn ${ask?.danger ? 'stop' : 'primary'}`} ref={askOk}
              onClick={() => { const go = ask?.run; setAsk(null); go?.(); }}>{ask?.ok}</button>
          </div>
        </div>
      </div>

      {/* ── run dock ── */}
      {run && (
        <div className={`dock${runActive ? ' rx-on' : ''}${run.min ? ' min' : ''}${run.full && !run.min ? ' full' : ''}`} inert={!!ask}>
          <div className="dock-head" onClick={() => setRun((r) => ({ ...r, min: !r.min }))}>
            <div className={`brand-mark ${runActive ? 'run' : runBad ? 'bad' : 'ok'}`}>
              <Ico n={runActive ? 'refresh' : runBad ? 'alert' : 'check'} className={runActive ? 'spin' : ''} />
            </div>
            <div className="tx">
              <b>{runActive ? (run.stopping ? 'Stopping validation…' : 'Validation running') : run.stopped ? 'Validation stopped' : runBad ? 'Validation finished with errors' : 'Validation complete'}</b>
              <span>{run.dbs.map((d) => RUN_DBS.find((x) => x.id === d)?.label).join(' & ')}{run.dbs.length > 1 ? ' · side by side' : ''}
                {(() => { const b = run.dbs.map((d) => run.by?.[d]).find(Boolean); return b ? ` · started by ${cleanName(b.started_by)} at ${new Date(b.started_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : ''; })()}
              </span>
            </div>
            {!run.min && (
              <button type="button" className="btn sm icon ghost" aria-label={run.full ? 'Exit full screen' : 'Full screen'}
                onClick={(e) => { e.stopPropagation(); setRun((r) => ({ ...r, full: !r.full })); }}>
                <Ico n={run.full ? 'shrink' : 'expand'} />
              </button>
            )}
            <button type="button" className="btn sm icon ghost" aria-label={run.min ? 'Expand' : 'Minimise'}
              onClick={(e) => { e.stopPropagation(); setRun((r) => ({ ...r, min: !r.min })); }}>
              <Ico n={run.min ? 'down' : 'min'} style={run.min ? { transform: 'rotate(180deg)' } : undefined} />
            </button>
          </div>
          <div className="dock-body"><div>
            <div className="jobs">{run.dbs.map((d) => <RunJob key={`${run.id}-${d}`} db={d} runId={run.runIds?.[d]} watch={!!run.watch?.[d]} onDone={onJobDone} />)}</div>
            <div className="dock-foot">
              {runFooterDone ? (
                <>
                  <button type="button" className="btn sm" onClick={() => setRun(null)}>Dismiss</button>
                  {canRun && (
                    <button type="button" className="btn sm" onClick={() => startRun(run.dbs)}
                      data-tip={`Validate ${run.dbs.map((d) => RUN_DBS.find((x) => x.id === d)?.label || d).join(' & ')} again`}>
                      <Ico n="play" />Run again
                    </button>
                  )}
                  <button type="button" className="btn sm primary" onClick={() => { setRun(null); showAllRuns(); }}><Ico n="refresh" />Load new results</button>
                </>
              ) : (
                <>
                  {canRun && (
                    <button type="button" className="btn sm stop" disabled={run.stopping} onClick={stopRun}>
                      <Ico n="stop" />{run.stopping ? 'Stopping…' : 'Stop validation'}
                    </button>
                  )}
                  <button type="button" className="btn sm" onClick={() => setRun((r) => ({ ...r, min: true, full: false }))}>Run in background</button>
                </>
              )}
            </div>
          </div></div>
        </div>
      )}

      {/* ── toasts ── */}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}${t.onClick ? ' click' : ''}`} onClick={() => { if (t.onClick) { t.onClick(); dismissToast(t.id); } }}>
            <span className="ic"><Ico n={t.kind === 'ok' ? 'checkc' : t.kind === 'bad' ? 'xc' : t.kind === 'warn' ? 'alert' : 'clock'} /></span>
            <div className="tx"><b>{t.title}</b>{t.sub && <span>{t.sub}</span>}</div>
            <button type="button" className="btn sm icon ghost" onClick={(e) => { e.stopPropagation(); dismissToast(t.id); }} aria-label="Dismiss"><Ico n="x" /></button>
            <span className="life" />
          </div>
        ))}
      </div>
    </div>
  );
}

function CountText({ n }) {
  return <>{useCountUp(n)}</>;
}

function Spectrum({ counts, total, onPick }) {
  const mounted = useMounted();
  return (
    <div className="spectrum">
      <div className="spectrum-bar">
        {SPECTRUM.map((k) => (
          <button type="button" key={k} data-tip={`${TILE_NAME[k]}: ${counts[k]}`} aria-label={`${TILE_NAME[k]}: ${counts[k]}`} onClick={() => onPick(k)}
            style={{ width: mounted && total ? `${(counts[k] / total) * 100}%` : 0, background: k === 'PASSED' ? 'linear-gradient(90deg,var(--green),var(--green-light))' : COLOR[k] }} />
        ))}
      </div>
      <div className="spectrum-legend">
        {SPECTRUM.filter((k) => counts[k]).map((k) => (
          <button type="button" key={k} onClick={() => onPick(k)}><i style={{ background: COLOR[k] }} />{TILE_NAME[k]} <b>{fmt(counts[k])}</b></button>
        ))}
      </div>
    </div>
  );
}

const Row = React.memo(function Row({ t, i, sel, focused, flash, isBusy, refresh, srcIdx, onOpen, onToggle, onRevalidate }) {
  const diff = t._rs - t._rt;
  const ok = t._match;
  const meter = Math.min(100, Math.max(4, (t._rs ? Math.abs(diff) / t._rs : 1) * 400));
  return (
    <tr data-row={i}
      className={`enter${sel ? ' sel' : ''}${focused ? ' focus' : ''}${flash ? ` flash-${flash}` : ''}`}
      style={{ animationDelay: `${Math.min(i, 14) * 18}ms` }}
      onClick={(e) => { if (e.target.closest('.check, .iconbtn')) return; onOpen(i, t._key); }}>
      <td className="chk"><Tick on={sel} onClick={() => onToggle(t._key)} label={`Select ${t.table_name}`} /></td>
      <td><div className="tname"><span className={`db c${srcIdx % 3}`}>{abbr(t._src)}</span>
        <div><b data-tip={t.table_name}>{t.table_name}</b><small>{srcWhere(t)}</small></div></div></td>
      <td className="arrow-col"><Ico n="arrow" /></td>
      <td><div className="tname"><div><b data-tip={t.snowflake_table}>{t.snowflake_table}</b><small>{t.target_database}.{t.target_schema}</small></div></div></td>
      <td><Status s={isBusy ? 'RUNNING' : t.status} /></td>
      <td className="r rows"><div className="pair"><span className="src">{t._hasRows ? <Num v={t._rs} /> : '-'}</span><span className="sep">/</span><span className="tgt">{t._hasRows ? <Num v={t._rt} /> : '-'}</span></div></td>
      <td className="r">{t._hasRows ? (
        <div className={`drift ${ok ? 'ok' : 'bad'}`}><span className="meter"><i style={{ width: `${ok ? 100 : meter}%` }} /></span>
          <b>{ok ? 'exact' : diff === 0 ? 'mismatch' : <>{diff > 0 ? '−' : '+'}<Num v={Math.abs(diff)} /></>}</b></div>
      ) : <span className="muted">-</span>}</td>
      <td><div className="when">{ago(t._t)}<small>{stamp(t._t)}</small></div></td>
      <td className="r">
        <div className={`row-acts${isBusy ? ' busy' : ''}`}>
          {refresh !== 'hidden' && (
            <button type="button" className="iconbtn go" disabled={isBusy || refresh !== 'active'} onClick={() => onRevalidate([t])}
              data-tip={refreshBlocked(t, refresh) || (isBusy ? 'Validating…' : 'Re-validate (V)')} aria-label="Re-validate">
              <Ico n="refresh" className={isBusy ? 'spin' : ''} />
            </button>
          )}
          <button type="button" className="iconbtn" onClick={() => onOpen(i, t._key)} data-tip="Details (Enter)" aria-label="Details">
            <Ico n="grid" />
          </button>
        </div>
      </td>
    </tr>
  );
});

// Map + its hover tooltip live in their own component so hovering cells
// doesn't re-render the whole page.
// With one source picked, the other sources fold into a single row of chips
// (name, health bar, pass rate). A chip switches the source; "Show" opens the
// rest of the map underneath, greyed out. Open/closed is kept for the session.
const OTHERS_KEY = 'itc.map.othersOpen';
const readOthersOpen = () => { try { return sessionStorage.getItem(OTHERS_KEY) === '1'; } catch { return false; } };
const writeOthersOpen = (v) => { try { sessionStorage.setItem(OTHERS_KEY, v ? '1' : '0'); } catch { /* storage off */ } };

const bandsOf = (list) => {
  const bands = {};
  list.forEach((t) => { (bands[t.status] ||= []).push(t); });
  const order = Object.keys(bands).sort((a, b) => (SEVERITY[a] ?? 9) - (SEVERITY[b] ?? 9));
  const ok = bands.PASSED?.length || 0;
  const pct = list.length ? Math.round((ok / list.length) * 100) : 0;
  return { bands, order, ok, pct, tone: pct === 100 ? 'ok' : pct >= 85 ? 'mid' : 'bad' };
};

const HealthBar = ({ list, bands, order }) => (
  <span className="mg-bar">
    {order.map((st) => <i key={st} style={{ width: `${(bands[st].length / list.length) * 100}%`, background: CELL[st] || 'var(--line-2)' }} />)}
  </span>
);

const TableMap = React.memo(function TableMap({ groups, visibleKeys, busy, openKey, onOpen, activeDb = 'all', onPickDb }) {
  const [tip, setTip] = useState(null);
  const tipRef = useRef(null);
  useFloating(tipRef, tip?.rect, 10);
  const showTip = (e, t) => setTip({ t, rect: e.currentTarget.getBoundingClientRect() });
  const showSrcTip = (e, s) => setTip({ s, rect: e.currentTarget.getBoundingClientRect() });
  useEffect(() => {
    if (!tip) return undefined;
    const hide = () => setTip(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [tip]);
  const [othersOpen, setOthersOpen] = useState(readOthersOpen);
  // The cells pop in once, when the map first shows. After that a source
  // switch or Show/Hide must not replay it: 500+ cells animating for over a
  // second is what made the page feel stuck after picking a source.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSettled(true), 2000);
    return () => clearTimeout(t);
  }, []);
  const toggleOthers = () => setOthersOpen((o) => { writeOthersOpen(!o); return !o; });

  const [mine, rest] = useMemo(() => {
    const own = ([name]) => name.startsWith(`${activeDb} · `);
    if (activeDb === 'all' || !groups.some(own)) return [groups, []];
    return [groups.filter(own), groups.filter((g) => !own(g))];
  }, [groups, activeDb]);
  // one chip per other source, all its schemas together
  const restSources = useMemo(() => {
    const by = new Map();
    rest.forEach(([name, list]) => {
      const src = name.split(' · ')[0];
      by.set(src, [...(by.get(src) || []), ...list]);
    });
    return [...by.entries()].map(([src, list]) => ({ src, list, engine: list[0]?._engine, ...bandsOf(list) }));
  }, [rest]);

  let n = 0;
  const groupCard = ([name, list], dimmed) => {
    const { bands, order, ok, pct, tone } = bandsOf(list);
    const [src, schema] = name.split(' · ');
    return (
      <div className={`mg${list.length > 48 ? ' wide' : ''}${dimmed ? ' mg-other' : ''}`} key={name}>
        <div className="mg-head">
          <span className="mg-src">{src}</span>
          <b className="mg-name" data-tip={schema}>{schema}</b>
          <HealthBar list={list} bands={bands} order={order} />
          <span className="sp" />
          <span className="mg-count">{fmt(ok)} / {fmt(list.length)} passed</span>
          <span className={`mg-pct ${tone}`}>{pct}%</span>
        </div>
        <div className="cells">
          {list.map((t) => ( // report order, unsorted, so it reads like a heat map
            <button type="button" key={t._key} aria-label={`${t.table_name}: ${LABEL[t.status] || t.status}`}
              className={`cell ${t.status}${visibleKeys.has(t._key) ? '' : ' dim'}${busy.has(t._key) ? ' busy' : ''}${openKey === t._key ? ' hot' : ''}`}
              style={{ '--cc': CELL[t.status] || 'var(--line-2)', animationDelay: `${Math.min(1400, 400 + (n++) * 4)}ms` }}
              onClick={() => onOpen(t._key)}
              onMouseEnter={(e) => showTip(e, t)} onMouseLeave={() => setTip(null)} />
          ))}
        </div>
      </div>
    );
  };

  return (
    <>
      <div className={`map${settled ? ' settled' : ''}`}>
        {mine.map((g) => groupCard(g, false))}
        {restSources.length > 0 && (
          <div className="map-others">
            <span className="mo-lbl">{restSources.length} other source{restSources.length > 1 ? 's' : ''}</span>
            <div className="mo-chips">
              {restSources.map((r) => (
                <button type="button" key={r.src} className="mo-chip" onClick={() => onPickDb?.(r.src)}
                  aria-label={`Show only ${r.src}: ${r.ok} of ${r.list.length} passed`}
                  onMouseEnter={(e) => showSrcTip(e, r)} onMouseLeave={() => setTip(null)}
                  onFocus={(e) => showSrcTip(e, r)} onBlur={() => setTip(null)}>
                  <b>{r.src}</b>
                  <HealthBar list={r.list} bands={r.bands} order={r.order} />
                  <span className={`mg-pct ${r.tone}`}>{r.pct}%</span>
                </button>
              ))}
            </div>
            <button type="button" className="btn sm mo-toggle" onClick={toggleOthers} aria-expanded={othersOpen}>
              {othersOpen ? 'Hide' : 'Show'}<Ico n="down" />
            </button>
          </div>
        )}
        {/* kept mounted while folded, so switching sources doesn't rebuild hundreds of cells */}
        <div style={{ display: othersOpen ? 'contents' : 'none' }}>{rest.map((g) => groupCard(g, true))}</div>
      </div>
      {tip?.s && (
        <div className="tip" ref={tipRef}>
          <b>{tip.s.src}</b>
          <div className="r"><span>{tip.s.engine}</span><span>{fmt(tip.s.list.length)} table{tip.s.list.length === 1 ? '' : 's'}</span></div>
          {tip.s.order.map((st) => (
            <div className="r" key={st}><span><i className="tip-dot" style={{ background: CELL[st] || 'var(--line-2)' }} />{LABEL[st] || st}</span><span>{fmt(tip.s.bands[st].length)}</span></div>
          ))}
          <div className="r tip-hint"><span>Click to show only {tip.s.src}</span></div>
        </div>
      )}
      {tip?.t && (
        <div className="tip" ref={tipRef}>
          <b>{tip.t.table_name}</b>
          <Status s={busy.has(tip.t._key) ? 'RUNNING' : tip.t.status} />
          {tip.t.status === 'TABLE_NOT_FOUND' ? (
            <>
              <div className="r"><span>Found in</span><span>{tip.t._engine} · {tip.t._src}</span></div>
              <div className="r"><span>Missing in</span><span className="bad-t">Snowflake</span></div>
            </>
          ) : (
            <>
              <div className="r"><span>Source rows</span><span>{tip.t._hasRows ? fmt(tip.t._rs) : '-'}</span></div>
              <div className="r"><span>Snowflake rows</span><span>{tip.t._hasRows ? fmt(tip.t._rt) : '-'}</span></div>
            </>
          )}
          <div className="r"><span>Checked</span><span>{ago(tip.t._t)}</span></div>
        </div>
      )}
    </>
  );
});

// Typing stays local; the page only re-filters once you pause.
function SearchInput({ inputRef, value, onSearch }) {
  const [v, setV] = useState(value);
  useEffect(() => { setV(value); }, [value]); // cleared from a chip / "Clear all"
  useEffect(() => {
    if (v.trim() === value) return undefined;
    const h = setTimeout(() => onSearch(v.trim()), 200);
    return () => clearTimeout(h);
  }, [v]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <input ref={inputRef} value={v} onChange={(e) => setV(e.target.value)} placeholder="Search source or Snowflake tables…" autoComplete="off" spellCheck={false} />
      {v
        ? <button type="button" className="btn sm icon ghost clear" onClick={() => { setV(''); onSearch(''); inputRef.current?.focus(); }} aria-label="Clear search"><Ico n="x" /></button>
        : <span className="kbd">/</span>}
    </>
  );
}