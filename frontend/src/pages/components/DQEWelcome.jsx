import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useReducedMotion } from '../../utils/motion';
import { usePerfTier } from '../../utils/perfTier';
import { createScene } from './dqeScene';
import logo from '/sh_logo.png';
import './DQEWelcome.css';

// The DQ Engine picker: the story and the validation gate on top, the suites
// along the bottom. Pick a suite (click, tap, or its number key) and the camera
// dives into the gate while the suite's code loads behind the wipe.

const pad2 = (n) => String(n).padStart(2, '0');

// J&J icons, inlined so they take currentColor
const Icon = ({ name, className = 'dqw-ic' }) => {
  const [vb, d] = ICONS[name];
  return <svg className={className} viewBox={vb} aria-hidden="true" focusable="false">{d.map((p) => <path key={p} d={p} />)}</svg>;
};
const ICONS = {
  database: ['0 0 32 32', ['M2,2v6.51c0,1.09,0.89,1.98,1.98,1.98h24.03c1.1,0,1.98-0.89,1.98-1.98V2H2z M5,6.99c-0.55,0-1-0.45-1-1 c0-0.55,0.45-1,1-1s1,0.45,1,1C6,6.54,5.55,6.99,5,6.99z M8,6.99c-0.55,0-1-0.45-1-1c0-0.55,0.45-1,1-1s1,0.45,1,1 C9,6.54,8.55,6.99,8,6.99z M11,6.99c-0.55,0-1-0.45-1-1c0-0.55,0.45-1,1-1s1,0.45,1,1C12,6.54,11.55,6.99,11,6.99z M28,6.99H16v-2 h12V6.99z M2,18.26c0,1.1,0.89,1.98,1.98,1.98h24.03c1.1,0,1.98-0.89,1.98-1.98v-6.51H2V18.26z M16,14.74h12v2H16V14.74z M11,14.74 c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1S10.45,14.74,11,14.74z M8,14.74c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1 S7.45,14.74,8,14.74z M5,14.74c0.55,0,1,0.45,1,1s-0.45,1-1,1s-1-0.45-1-1S4.45,14.74,5,14.74z M2,28.02C2,29.11,2.89,30,3.98,30 h24.03c1.1,0,1.98-0.89,1.98-1.98v-6.51H2V28.02z M16,24.5h12v2H16V24.5z M11,24.5c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1 C10,24.95,10.45,24.5,11,24.5z M8,24.5c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1C7,24.95,7.45,24.5,8,24.5z M5,24.5 c0.55,0,1,0.45,1,1c0,0.55-0.45,1-1,1s-1-0.45-1-1C4,24.95,4.45,24.5,5,24.5z']],
  check: ['0 0 16 16', ['M5.997,10.29l-2.695-2.43-.71.704,3.404,3.583,7.412-7.589-.705-.705-6.706,6.436Z']],
  analysis: ['0 0 32 32', ['M20.01 22.95v1.39c0 1.02.11 1.66 1.97 1.66H24v2H8v-1.99h2.03c1.86 0 1.97-.64 1.97-1.66v-1.4c0-.72-.5-.95-1.32-.95H4V4h8.55v2H6v14h20.01v-3.02H28V22h-6.66c-.82 0-1.33.24-1.33.95zm-9.36-10.49h5.05l1.63-3.24 3.49 7.98 3.11-4.74H27v-2h-4.16l-1.68 2.55-3.71-8.48-2.98 5.93h-3.83v2z']],
  records: ['0 0 320 320', [
    'M110.2 103.1H181.4V117.3H110.2z',
    'M256.4 207.9c.9-4.2 1.3-8.6 1.3-13 0-17.9-7.5-34-19.4-45.5V79.9c0-5.8-2.3-11.3-6.4-15.4l-38.2-38c-4.1-4.1-9.6-6.4-15.4-6.4H81.7v151.8c-9.1 9.3-14.9 21.9-15.3 35.8-22.4 2.2-40.1 21.2-40.1 44.3s20 48.1 44.6 48.1h172.5c31.2 0 50.3-23.5 50.3-48.1s-16.1-40.5-37.3-43.9ZM95.9 161.4V34.2h74.2c3.8 0 6.8 3.1 6.8 6.8v40.2h40.3c3.8 0 6.8 3.1 6.8 6.8v51c-8.9-4.7-19-7.4-29.7-7.4h-84.2v14.2h44.3c-5 4.1-9.4 8.9-13 14.3-1.8-.8-3.2-1.2-3.8-1.4h-.2c-5.6-1.9-11.6-3-17.6-3-8.6 0-16.7 2.1-24 5.7Zm115 119.4H68.6c-10.4 0-23.1-14.2-23.1-29S56.1 227 70.9 227h17.9l-3-12.2c-.3-1.9-.5-3.8-.5-5.7 0-19.7 18.4-34.6 35.3-34.6s11.7 2.1 17.5 6.1l.8.5.2.2c5.8 4.3 14 11.8 19.9 26.6l17.8-7.1c-5.8-14.7-12.5-23.5-19.6-29.9 8.3-12.7 21.7-20.3 37.1-20.3s17.4 2.7 24.6 7.6c13.2 10.1 14.9 24.4 12.3 37.2-3.1 15.3-16.4 24-17.2 24.5l6.6 10.2c2-.4 45.1-9.1 45.1 22.9s-35.2 27.6-54.8 27.6Z',
  ]],
  safety: ['0 0 32 32', [
    'm16.415969,1.908345h-.831938c-.925867,1.838314-4.199945,3.354588-7.239201,3.354588v6.085222c0,2.167063.945994,3.978541,2.784308,5.481396l4.454893,3.864485h.831938l4.454892-3.864485c1.838314-1.502855,2.784308-3.314333,2.784308-5.481396v-6.085222c-3.039257,0-6.313334-1.516274-7.2392-3.354588Zm5.917492,9.43981c0,1.737677-.751428,3.193568-2.294538,4.454892l-4.038924,3.50219-4.038924-3.502189c-1.54311-1.261324-2.294538-2.717217-2.294538-4.454892v-3.461934c0-.771555.530025-1.449182,1.321708-1.62362,2.697088-.583698,4.428055-1.979207,5.011754-2.670252.576989.691045,2.314666,2.086554,5.011754,2.670252.791683.167729,1.321707.845356,1.321707,1.62362v3.461933Z',
    'm14.889367,13.75669l1.109053-.011832c.94384-2.548423,2.748805-4.671981,4.105677-5.875364l-.165213-.283206c-2.619088.967395-3.987792,2.701695-4.789975,3.77536-.64891-.507362-1.179827-.802291-2.359654-.955672l-.129717.306762c.84951.613523,1.734191,1.68708,2.229829,3.043952Z',
    'm9.245395,29.999955h5.903782l-.039166-.138714-.727187-1.167446c-.539191-.865531-.288654-1.503839-.102818-2.575993.197987-1.166768-.669826-2.483722-1.917269-3.382313-1.247505-.898652-3.061277-2.630208-3.619527-3.120365-.335221-.297043-.954594-.796513-1.25102-.904327l-.744148.645401c.091407.235488.37155.748651.856279,1.450611.473997.684814,1.278775,1.811861,1.649955,2.331562.125515.17714.083697.422558-.093504.548073-.138653.098253-.324736.096218-.461292-.004873-.287729-.208102-.740818-.605619-1.31128-1.064443-1.704047-1.365125-2.47225-2.712548-2.851571-3.930632-.379383-1.218084-.551527-2.636437-1.368579-3.186669l-.726262.128352c.10769.731257.185837,1.757584.230923,2.045683.261269,1.726375.945651,6.327326,1.747407,7.614243,1.118659,1.795824,3.501413,2.790448,4.76261,4.697293l.062665.014556Z',
    'm22.754605,29.999955h-5.903782s.039166-.138714.039166-.138714l.727187-1.167446c.539191-.865531.288654-1.503839.102818-2.575993-.197987-1.166768.669826-2.483722,1.917269-3.382313,1.247505-.898652,3.061277-2.630208,3.619527-3.120365.335221-.297043.954594-.796513,1.25102-.904327l.744148.645401c-.091407.235488-.37155.748651-.856279,1.450611-.473997.684814-1.278775,1.811861-1.649955,2.331562-.125515.17714-.083697.422558.093504.548073.138653.098253.324736.096218.461292-.004873.287729-.208102.740818-.605619,1.31128-1.064443,1.704047-1.365125,2.47225-2.712548,2.851571-3.930632.379383-1.218084.551527-2.636437,1.368579-3.186669l.726262.128352c-.10769.731257-.185837,1.757584-.230923,2.045683-.261269,1.726375-.945651,6.327326-1.747407,7.614243-1.118659,1.795824-3.501413,2.790448-4.76261,4.697293l-.062665.014556Z',
  ]],
  chev: ['0 0 32 32', ['M24.6666 15.9646L9.99999 2L8 3.77215L18.9583 16L8.07415 28.1569L9.99999 30L24.6666 15.9646Z']],
};

// Small diagrams, one per suite, on a 60 x 30 grid at 1:1, so fills sit on whole
// pixels and 1px strokes on half pixels: every edge stays on the pixel grid.
const VIZ = {
  // row counts that level out when source and target match
  IT_Checks: '<line class="base" x1="0" y1="29.5" x2="60" y2="29.5"/><line class="tgt" x1="0" y1="3.5" x2="60" y2="3.5"/><g class="bars">' +
    [0.55, 0.85, 0.4, 0.95, 0.62, 0.78].map((s, i) => `<rect x="${2 + i * 10}" y="4" width="6" height="25" rx="1" style="--s:${s};--d:${i * 45}ms"/>`).join('') + '</g>',
  // source fields linked to their targets
  Data_Validation: (() => {
    const pairs = [[4.5, 11.5], [11.5, 25.5], [18.5, 4.5], [25.5, 18.5]];
    const link = (a, b) => `M7 ${a} C30 ${a} 30 ${b} 53 ${b}`;
    return pairs.map(([a, b]) => `<path class="ln0" d="${link(a, b)}"/>`).join('') +
      pairs.map(([a, b], i) => `<path class="lk" d="${link(a, b)}" style="--d:${i * 90}ms"/>`).join('') +
      pairs.map(([a, b], i) => `<path class="fl" d="${link(a, b)}" style="animation-delay:${-i * 0.35}s"/>`).join('') +
      [4.5, 11.5, 18.5, 25.5].map((y) => `<circle class="dot" cx="5" cy="${y}" r="2"/><circle class="dot" cx="55" cy="${y}" r="2"/>`).join('');
  })(),
  // a rule graph that lights up
  Business_defined_checks: (() => {
    const N = [[6.5, 15], [23.5, 5.5], [23.5, 24.5], [40, 15], [55, 6.5]];
    const E = [[0, 1], [0, 2], [1, 3], [2, 3], [3, 4]];
    const seg = ([a, b]) => `M${N[a][0]} ${N[a][1]}L${N[b][0]} ${N[b][1]}`;
    return E.map((e) => `<path class="ln0" d="${seg(e)}"/>`).join('') +
      E.map((e, i) => `<path class="lk" d="${seg(e)}" style="--d:${i * 80}ms"/>`).join('') +
      E.map((e, i) => `<path class="fl" d="${seg(e)}" style="animation-delay:${-i * 0.3}s"/>`).join('') +
      N.map(([x, y], i) => `<circle class="nd" cx="${x}" cy="${y}" r="3" style="--d:${i * 80}ms"/>`).join('');
  })(),
  // an issue grid where the open issues turn fixed
  IND_CTA_DQ: (() => {
    const bad = { 3: 0, 9: 1, 16: 2 };
    let s = '';
    for (let r = 0; r < 3; r++) for (let c = 0; c < 7; c++) {
      const i = r * 7 + c;
      s += i in bad
        ? `<rect class="bad" x="${c * 9}" y="${r * 11}" width="6" height="8" rx="1.25" style="--d:${bad[i] * 140}ms"/>`
        : `<rect class="cell" x="${c * 9}" y="${r * 11}" width="6" height="8" rx="1.25"/>`;
    }
    return s;
  })(),
  // pass rates and a gauge that fills up
  Safety_DQ: [0.62, 0.8, 0.5].map((s, i) => `<rect class="hb0" x="0" y="${5 + i * 8}" width="28" height="3" rx="1.5"/><rect class="hb" x="0" y="${5 + i * 8}" width="28" height="3" rx="1.5" style="--s:${s};--d:${i * 70}ms"/>`).join('') +
    '<circle class="trk" cx="47" cy="14.5" r="11.5"/><circle class="arc" cx="47" cy="14.5" r="11.5" transform="rotate(-90 47 14.5)"/>',
};
const SAFETY_RATES = [0.62, 0.8, 0.5];

const SUITE_INFO = {
  IT_Checks: { desc: 'Row counts, schema validation, constraint reconciliation and more.', color: '#004685', icon: 'database' },
  Data_Validation: { desc: 'Guided source-to-target validation with a redesigned setup flow.', color: '#0f68b2', icon: 'check', beta: true },
  Business_defined_checks: { desc: 'Custom logic and data-quality rules tailored to your domain.', color: '#ff6017', icon: 'analysis' },
  IND_CTA_DQ: { desc: 'Live IND/CTA issue tracker: open vs fixed, rule hotspots, name match scores.', color: '#8c3bbb', icon: 'records' },
  Safety_DQ: { desc: 'Safety data quality dashboard: pass rates by dimension, domain and rule.', color: '#328714', icon: 'safety' },
};

const ENVS = [['DEV', '#69d0ff'], ['QA', '#0f68b2'], ['PRD', '#328714']];

const WIPE_AT = 240;     // ms after the pick: the camera has started its dive
const MIN_LAUNCH = 950;  // the wipe has covered the page
const MIN_LAUNCH_LITE = 650; // no GPU: the fade, then a moment on the loading screen
const MAX_WAIT = 6000;   // slow network: stop waiting, the suite shows its own spinner

const isTypingIn = (el) => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], dialog, [role="dialog"], [role="menu"], [role="listbox"]');
const focusVisible = (el) => { try { return el.matches(':focus-visible'); } catch { return true; } };

// Played once per page load. Coming back from a suite, the page is simply there.
let introPlayed = false;

/**
 * suites: [{ id, name }] the person can open, in order. onOpen(id) opens one;
 * onPreload(id) starts fetching its code and may return a promise.
 * status: shown beside the suites heading (the engine badge on small screens).
 */
export default function DQEWelcome({ suites, onOpen, onPreload, status = null }) {
  const reduce = useReducedMotion();
  const tier = usePerfTier();
  const still = reduce || tier === 'min';
  const [calm] = useState(() => introPlayed || still);
  const uid = useId();

  const rootRef = useRef(null);
  const heroRef = useRef(null);
  const canvasRef = useRef(null);
  const rowsRef = useRef(null);
  const copyRef = useRef(null);
  const titleRef = useRef(null);
  const listRef = useRef(null);
  const sceneRef = useRef(null);
  const litRef = useRef(-1);
  const busyRef = useRef(false);
  const offTimer = useRef(0);
  const launchTimers = useRef([]);
  const launchSeq = useRef(0);

  const [launch, setLaunch] = useState(null);

  useEffect(() => { introPlayed = true; }, []);

  /* the scene */
  const startLite = tier !== 'full';
  const liteRef = useRef(startLite);
  useEffect(() => { liteRef.current = startLite; sceneRef.current?.setLite(startLite); }, [startLite]);
  useEffect(() => {
    const scene = createScene({
      root: rootRef.current, hero: heroRef.current, canvas: canvasRef.current, rows: rowsRef.current, copy: copyRef.current,
      suites, still, calm, lite: liteRef.current,
    });
    sceneRef.current = scene;
    scene?.setHover(litRef.current);
    return () => { scene?.destroy(); sceneRef.current = null; };
  }, [suites, still, calm]);

  /* the one lit suite: card, core and caption always agree. Set straight on the DOM, so a
     hover costs two class changes, not a render of the whole screen */
  const light = useCallback((i) => {
    if (i === litRef.current) return;
    litRef.current = i;
    listRef.current?.querySelectorAll('.dqw-suite').forEach((b, k) => b.classList.toggle('on', k === i));
    sceneRef.current?.setHover(i);
  }, []);
  // the suite that stays lit when nothing new happens: under a real mouse, else keyboard focus, else none
  const resting = useCallback(() => {
    const btns = [...(listRef.current?.querySelectorAll('.dqw-suite') ?? [])];
    const mouse = window.matchMedia?.('(hover: hover)').matches;
    const el = (mouse && btns.find((b) => b.matches(':hover'))) || btns.find((b) => b === document.activeElement && focusVisible(b));
    return el ? btns.indexOf(el) : -1;
  }, []);
  // pointing at a suite is a good sign it's next: start fetching its code. Not without a GPU,
  // where compiling it would stall the scene mid-hover; there it loads behind the opening fade
  const lightOn = (i) => {
    clearTimeout(offTimer.current);
    if (busyRef.current) return;
    light(i);
    if (tier === 'full') Promise.resolve(onPreload?.(suites[i]?.id)).catch(() => {});
  };
  // leaving one suite for the next must not flash the gate back to idle
  const lightOff = (i) => {
    clearTimeout(offTimer.current);
    offTimer.current = setTimeout(() => { if (litRef.current === i && !busyRef.current) light(resting()); }, 90);
  };
  useEffect(() => () => clearTimeout(offTimer.current), []);

  /* launch */
  const open = useCallback((i) => {
    if (busyRef.current) return;
    const s = suites[i];
    if (!s) return;
    const scene = sceneRef.current;
    if (still || !scene) { onOpen(s.id); return; }
    busyRef.current = true;
    light(i);
    const seq = ++launchSeq.current;
    const wait = (ms) => new Promise((res) => { launchTimers.current.push(setTimeout(res, ms)); });
    const root = rootRef.current, main = root.parentElement;
    const r = root.getBoundingClientRect();
    const top = main?.scrollTop ?? 0, height = main?.clientHeight || r.height, width = r.width;
    let cover, minTime, ready;
    if (tier === 'full') {
      // the camera dives into the gate and a wipe opens out of it, or out of the card when
      // the page is scrolled and the gate is off screen. The suite's code loads meanwhile
      let { x, y } = scene.launch();
      x -= r.left; y -= r.top + top;
      if (x < 0 || x > width || y < 0 || y > height) {
        const c = listRef.current?.querySelectorAll('.dqw-suite')[i]?.getBoundingClientRect();
        if (c) { x = c.left + c.width / 2 - r.left; y = c.top + c.height / 2 - r.top - top; }
      }
      // big enough to reach the farthest corner, wherever it starts
      const radius = Math.ceil(Math.hypot(Math.max(x, width - x), Math.max(y, height - y))) + 2;
      setLaunch({ i, on: false, top, height, lx: x, ly: y, radius });
      launchTimers.current.push(setTimeout(() => setLaunch((l) => l && { ...l, on: true }), WIPE_AT));
      cover = WIPE_AT + 800;
      minTime = MIN_LAUNCH;
      ready = Promise.resolve(onPreload?.(s.id));
    } else {
      // no GPU: the scene holds still and the loading screen simply fades in, the cheapest
      // full-screen change there is. The code loads once it covers the page, so compiling
      // it can't stall anything still on screen
      scene.rest(true);
      setLaunch({ i, on: true, top, height, lx: 0, ly: 0, radius: 0 });
      cover = 260;
      minTime = MIN_LAUNCH_LITE;
      ready = wait(cover).then(() => onPreload?.(s.id));
    }
    // once the page is covered, the scene under it can rest
    launchTimers.current.push(setTimeout(() => sceneRef.current?.rest(true), cover));
    Promise.all([wait(minTime), Promise.race([ready.catch(() => {}), wait(MAX_WAIT)])]).then(() => {
      if (launchSeq.current === seq) onOpen(s.id);
    });
  }, [suites, still, tier, onOpen, onPreload, light]);

  const cancel = useCallback(() => {
    launchSeq.current++;
    launchTimers.current.forEach(clearTimeout);
    launchTimers.current = [];
    sceneRef.current?.cancel();
    setLaunch((l) => l && { ...l, on: false });
    light(resting());
    launchTimers.current.push(setTimeout(() => { busyRef.current = false; }, 700));
  }, [light, resting]);
  useEffect(() => () => { launchSeq.current++; launchTimers.current.forEach(clearTimeout); }, []);

  /* number keys open a suite; Esc backs out of a launch */
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { if (busyRef.current) cancel(); return; }
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat || busyRef.current) return;
      if (!/^[1-9]$/.test(e.key) || isTypingIn(e.target) || e.target?.isContentEditable) return;
      const i = Number(e.key) - 1;
      if (i >= suites.length) return;
      e.preventDefault();
      // light the card first, so the key reads the same as a click
      listRef.current?.querySelectorAll('.dqw-suite')[i]?.focus({ preventScroll: true });
      open(i);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [suites.length, open, cancel]);

  /* the micro diagrams keep ticking, quietly. Not without a GPU: every tick is a repaint */
  const ticking = !still && tier === 'full';
  useEffect(() => {
    if (!ticking) return undefined;
    let step = 0;
    const id = setInterval(() => {
      if (document.hidden || busyRef.current || !listRef.current) return;
      for (const b of listRef.current.querySelectorAll('.dqw-suite')) {
        const viz = b.querySelector('.dqw-viz');
        if (!viz?.getClientRects().length) continue;
        const on = b.classList.contains('on');
        switch (b.dataset.check) {
          case 'IT_Checks': // row counts drift while the source is still loading
            if (!on) viz.querySelectorAll('.bars rect').forEach((r) => r.style.setProperty('--s', (0.35 + Math.random() * 0.6).toFixed(2)));
            break;
          case 'Business_defined_checks': { // one rule fires per tick
            const nds = viz.querySelectorAll('.nd');
            nds.forEach((n, k) => n.classList.toggle('hit', k === step % nds.length));
            break;
          }
          case 'IND_CTA_DQ': { // a new issue is flagged, the previous one gets fixed
            const cells = viz.querySelectorAll('.cell');
            cells.forEach((c) => {
              if (c.classList.contains('ok')) c.classList.remove('ok');
              else if (c.classList.contains('flag')) c.classList.replace('flag', 'ok');
            });
            cells[(Math.random() * cells.length) | 0]?.classList.add('flag');
            break;
          }
          case 'Safety_DQ': // pass rates settle around their level
            viz.querySelectorAll('.hb').forEach((h, k) => h.style.setProperty('--s', (SAFETY_RATES[k] + (Math.random() - 0.5) * 0.18).toFixed(2)));
            break;
          default:
        }
      }
      step++;
    }, 900);
    return () => clearInterval(id);
  }, [ticking]);

  /* the title decodes once, on the first visit, where there's a GPU (it repaints the title
     every few frames). Letters never move: each is measured in the kerned line first, and
     the scramble glyph floats over it */
  const decode = !calm && !still && tier === 'full';
  useEffect(() => {
    if (!decode || !titleRef.current) return undefined;
    const lines = [...titleRef.current.querySelectorAll('[data-t]')];
    // measurements come back zoomed on big screens (see --z); font sizes don't
    const zoom = () => parseFloat(getComputedStyle(rootRef.current).getPropertyValue('--z')) || 1;
    const b0 = performance.now();
    const glyphs = '01<>/#%=+ABCDEF', thin = '!:;.'; // thin letters (i, l, t) get narrow ink, so neighbours never fuse
    const pickGlyph = (set = glyphs) => set[(Math.random() * set.length) | 0];
    let raf = 0, dead = false;
    const restore = () => lines.forEach((el) => { el.textContent = el.dataset.t; el.style.removeProperty('--gly'); });
    (document.fonts?.ready ?? Promise.resolve()).then(() => {
      // fonts still loading after the lines have started to rise: the real letters are already
      // showing, and scrambling them now would read as a glitch. Keep them
      if (dead || performance.now() - b0 > 250) return;
      const cells = [];
      try {
        for (const el of lines) {
          const txt = el.dataset.t, node = el.firstChild, rg = document.createRange();
          if (!node) continue;
          const em = (parseFloat(getComputedStyle(el).fontSize) || 1) * zoom();
          const xs = [...txt].map((_, i) => { rg.setStart(node, i); rg.setEnd(node, i + 1); return rg.getBoundingClientRect().left; });
          xs.push(rg.getBoundingClientRect().right);
          el.innerHTML = [...txt].map((c) => (c === ' ' ? '<span class="ch"> </span>' : `<span class="ch scr" data-g="${pickGlyph()}">${c}</span>`)).join('');
          const spans = [...el.children];
          const sx = spans.map((s) => s.getBoundingClientRect().left);
          sx.push(spans[spans.length - 1].getBoundingClientRect().right);
          // one span per letter loses the kerning between them: hand it back as a margin
          spans.forEach((s, i) => {
            const d = (xs[i + 1] - xs[i]) - (sx[i + 1] - sx[i]);
            if (Math.abs(d) > 0.01) s.style.marginRight = (d / em).toFixed(4) + 'em';
            if ((xs[i + 1] - xs[i]) / em < 0.4) { s.dataset.n = ''; s.dataset.g = pickGlyph(thin); }
          });
          // sit the glyph on the line's baseline (the mono font has different metrics on every OS)
          const probe = document.createElement('i'); probe.className = 'bl'; el.appendChild(probe);
          const gl = document.createElement('b'); gl.className = 'gl'; gl.innerHTML = '0<i class="bl"></i>'; spans[0].appendChild(gl);
          const dy = probe.getBoundingClientRect().bottom - gl.lastChild.getBoundingClientRect().bottom;
          probe.remove(); gl.remove();
          el.style.setProperty('--gly', (dy / (em * 0.78)).toFixed(4) + 'em');
          cells.push(...spans.filter((s) => s.classList.contains('scr')));
        }
      } catch { restore(); return; } // no layout to measure (a test DOM): plain text it is
      // one loop for every letter: glyphs change every 45ms, letters settle 55ms apart
      let next = 0;
      const tick = (now) => {
        if (dead) return;
        if (now >= next) {
          next = now + 45;
          let left = 0;
          cells.forEach((s, n) => {
            if (!s.classList.contains('scr')) return;
            if (now - b0 >= 400 + n * 55) s.classList.remove('scr');
            else { s.dataset.g = pickGlyph('n' in s.dataset ? thin : glyphs); left++; }
          });
          if (!left) { restore(); return; }
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });
    return () => { dead = true; cancelAnimationFrame(raf); restore(); };
  }, [decode]);

  const n = suites.length;
  const active = launch ? suites[launch.i] : null;

  return (
    <div ref={rootRef} className={`dqw${calm ? ' calm' : ''}`}>
      <div className="dqw-page">
        <section ref={heroRef} className="dqw-hero" aria-labelledby={`${uid}t`}>
          <div className="dqw-sky" />
          <canvas ref={canvasRef} className="dqw-scene" aria-hidden="true" />
          <div ref={rowsRef} className="dqw-rows" aria-hidden="true" />
          <div className="dqw-veil" />
          <div className="dqw-copy">
            <img className="dqw-logo" src={logo} alt="GRA SmartHub" width={190} height={50} draggable={false} />
            <div ref={copyRef} className="dqw-main">
              <p className="dqw-eyebrow"><i />Data Quality Suite</p>
              <h1 ref={titleRef} id={`${uid}t`} aria-label="Data Quality Engine">
                <span className="ln a" aria-hidden="true"><span data-t="Data Quality" data-measure="">Data Quality</span></span>
                <span className="ln b" aria-hidden="true"><span data-t="Engine." data-measure="">Engine.</span></span>
              </h1>
              <p className="dqw-lede" data-measure="">
                IT checks, source-to-target validation and business rules, plus live IND/CTA and Safety quality dashboards, in one place.
              </p>
              <ul className="dqw-envs" aria-label="Environments" data-measure="">
                <li className="dqw-envs-label" aria-hidden="true">Environments</li>
                {ENVS.map(([label, dot]) => <li key={label} className="dqw-env"><i style={{ background: dot }} />{label}</li>)}
              </ul>
            </div>
          </div>
        </section>

        <section className="dqw-bar" aria-labelledby={`${uid}h`}>
          <div className="dqw-bar-h">
            <div>
              <p className="dqw-kicker">Validation Suite</p>
              <h2 id={`${uid}h`}>Choose your check type</h2>
            </div>
            <div className="dqw-aside">
              {status}
              <p className="dqw-keys">
                Press <kbd>1</kbd> {n === 2 ? 'or' : 'to'} <kbd>{n}</kbd> to open a suite
              </p>
            </div>
          </div>
          <ol ref={listRef} className="dqw-suites" style={{ '--n': n }}>
            {suites.map((s, i) => {
              const info = SUITE_INFO[s.id] ?? { desc: '', color: '#eb1700', icon: 'check' };
              const id = `${uid}s${i}`;
              return (
                <li key={s.id} style={calm ? undefined : { animationDelay: `${0.5 + i * 0.06}s` }}>
                  <button
                    type="button"
                    className="dqw-suite"
                    data-check={s.id}
                    style={{ '--c': info.color }}
                    aria-keyshortcuts={String(i + 1)}
                    aria-labelledby={`${id}n${info.beta ? ` ${id}b` : ''}`}
                    aria-describedby={`${id}d`}
                    onPointerEnter={() => lightOn(i)}
                    onPointerLeave={() => lightOff(i)}
                    // a click also focuses the button; only keyboard focus (a visible ring) lights it
                    onFocus={(e) => { if (focusVisible(e.currentTarget)) lightOn(i); }}
                    onBlur={() => lightOff(i)}
                    onClick={() => open(i)}
                  >
                    <span className="dqw-top">
                      <span className="dqw-num" aria-hidden="true">{pad2(i + 1)}</span>
                      {VIZ[s.id] && <svg className="dqw-viz" viewBox="0 0 60 30" aria-hidden="true" focusable="false" dangerouslySetInnerHTML={{ __html: VIZ[s.id] }} />}
                    </span>
                    <span className="dqw-name">
                      <Icon name={info.icon} />
                      <span className="dqw-nt">
                        <span id={`${id}n`}>{s.name}</span>
                        {info.beta && <span className="dqw-badge" id={`${id}b`}>Beta</span>}
                      </span>
                    </span>
                    <span className="dqw-desc" id={`${id}d`}>{info.desc}</span>
                    <Icon name="chev" className="dqw-ic dqw-chev" />
                  </button>
                </li>
              );
            })}
          </ol>
          <p className="dqw-legal">Confidential · Internal Use Only · © {new Date().getFullYear()} Regulatory Integrated Data · Johnson &amp; Johnson</p>
        </section>
      </div>

      {/* the wipe is visual only; screen readers hear the status line instead */}
      <div
        className={`dqw-launch${launch?.on ? ' on' : ''}`}
        aria-hidden="true"
        style={launch ? { top: launch.top, height: launch.height, '--lx': `${launch.lx}px`, '--ly': `${launch.ly}px`, '--lr': `${launch.radius}px` } : undefined}
      >
        <div className="lnum">{launch ? pad2(launch.i + 1) : ''}</div>
        <div className="tag">{launch ? `${pad2(launch.i + 1)} / OPENING` : ''}</div>
        <div className="nm">{active?.name}</div>
        <div className="prog"><i /></div>
      </div>
      <p className="dqw-sr" role="status">{launch?.on ? `Opening ${active.name}` : ''}</p>
    </div>
  );
}
