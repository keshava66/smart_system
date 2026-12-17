/*
 * The validation gate on the DQE welcome screen, page side.
 *
 * Records stream in from the left, pass through the gate and leave on the
 * right in clean lanes; a point cloud inside the gate takes a different shape
 * for each suite under the pointer (gateRender.js draws all that). A few real
 * records ride along as DOM cards so their text stays sharp.
 *
 * Painting a canvas with no GPU is CPU work, and the browser does it on the
 * thread that owns the canvas. So where the browser allows, the canvas goes to
 * a worker (gateWorker.js) and is painted on its own thread; this side only
 * measures the layout, runs the record cards and forwards the pointer. Where
 * it doesn't, the same renderer runs here.
 *
 * Every position is in the welcome root's own coordinates, so the scene
 * scrolls with the page inside <main> and never has to know the portal around it.
 */
import { createRenderer } from './gateRender';
import { ROW_LAP_MS, ROW_PERIOD_MS, createPacer, rowPosition, smooth01, wallNow } from './gateMath';

// a second visit boots faster
let visits = 0;

const domCanvas = (w = 1, h = 1) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

const workerReady = (cv) => typeof Worker !== 'undefined'
  && typeof OffscreenCanvas !== 'undefined'
  && typeof cv.transferControlToOffscreen === 'function'
  && typeof self !== 'undefined' && 'OffscreenCanvasRenderingContext2D' in self;

/**
 * @param {object} o
 * @param {HTMLElement} o.root   welcome root; every coordinate is relative to it
 * @param {HTMLElement} o.frame  the scroll box around root (its height is the visible height)
 * @param {HTMLElement} o.sky    soft light behind the gate
 * @param {HTMLElement} o.slot    where the scene puts its own canvas (removed again on destroy)
 * @param {HTMLElement} o.rows   host for the record cards
 * @param {HTMLElement} o.hero   the hero section; the scene lives inside it
 * @param {HTMLElement} o.copy   the hero text; the gate stays clear of it
 * @param {boolean} o.still      one frame, no loop
 * @param {boolean} o.lite       start with fewer points (weaker machines)
 */
export function createGateScene(o) {
  const { root, frame, sky, slot, rows: rowsEl, hero: heroSec, copy: heroEl } = o;
  // A fresh canvas every time: once a canvas is handed to a worker it can't be
  // drawn on here or handed over again, and React may mount this twice.
  const cv = document.createElement('canvas');
  cv.className = 'dqw-scene';
  cv.setAttribute('aria-hidden', 'true');
  slot.appendChild(cv);
  let still = !!o.still;
  const firstVisit = visits++ === 0;

  // ---------------------------------------------------------------- the renderer
  let worker = null;
  let local = null;
  let send;
  if (workerReady(cv)) {
    try {
      worker = new Worker(new URL('./gateWorker.js', import.meta.url), { type: 'module' });
      const off = cv.transferControlToOffscreen();
      const fonts = [{ family: 'JohnsonText', weight: '700', url: new URL('/fonts/JohnsonText-Bold.otf', location.origin).href }];
      worker.postMessage({ t: 'init', canvas: off, still, lite: !!o.lite, firstVisit, fonts }, [off]);
      worker.onerror = (e) => { console.warn('DQE welcome: the gate couldn\'t start its drawing thread', e.message || e); };
      send = (m) => worker.postMessage(m);
    } catch {
      worker?.terminate();
      worker = null;
    }
  }
  if (!worker) {
    try {
      local = createRenderer({ canvas: cv, makeCanvas: domCanvas, still, lite: !!o.lite, firstVisit });
    } catch { local = null; }
    // No 2D context (blocked canvas): the page works without the scene.
    if (!local) { cv.remove(); return null; }
    send = (m) => local.handle(m);
  }

  let destroyed = false;
  let suites = [];
  let hoverSuite = -1;

  // ---------------------------------------------------------------- layout
  let W = 0, H = 0, VH = 0, GX = 0, GY = 0, S = 1, dim = false, heroR = 0;
  let devW = 0, devH = 0, sceneLeft = 0, Z = 1;
  let rootX = 0, rootY = 0;   // root's top-left in the viewport, refreshed on scroll and resize
  let lastLayout = null;

  function measureRoot() {
    const r = root.getBoundingClientRect();
    rootX = r.left; rootY = r.top;
  }

  function resize() {
    W = root.clientWidth;
    VH = frame.clientHeight || W;
    // 1 up to a 1840 x 1020 work area (1080p with the portal around it), then
    // grows so a 4K screen at 100% reads like 1080p
    Z = Math.max(1, Math.round(Math.min(W / 1840, VH / 1020) * 100) / 100);
    root.style.setProperty('--z', Z);
    // hover offsets rounded to whole device pixels, so lifted text rests sharp
    const u = Z * (window.devicePixelRatio || 1);
    root.style.setProperty('--lift', (Math.round(2 * u) / u).toFixed(4) + 'px');
    root.style.setProperty('--nudge', (Math.round(4 * u) / u).toFixed(4) + 'px');
    place();
  }

  // the canvas's backing size in device pixels
  function backing() {
    const native = window.devicePixelRatio || 1, width = Math.max(1, W - sceneLeft);
    const exact = devW && Math.abs(devW - width * native) < 2 && Math.abs(devH - H * native) < 2;
    let bw = exact ? devW : Math.round(width * native), bh = exact ? devH : Math.round(H * native);
    // past ~4.2M backing pixels the scene renders smaller rather than drop frames
    const k = Math.sqrt(4_200_000 / Math.max(1, bw * bh));
    if (k < 1) { bw = Math.round(bw * k); bh = Math.round(bh * k); }
    return { bw: Math.max(1, bw), bh: Math.max(1, bh) };
  }

  function sendLayout(m) {
    lastLayout = m;
    send({ t: 'layout', ...m, ...backing() });
  }

  // the gate sits in the open paper right of the copy
  function place() {
    measureRoot();
    const small = W < 900;
    const hr = heroSec.getBoundingClientRect();
    const hs = { left: hr.left - rootX, right: hr.right - rootX, top: hr.top - rootY, bottom: hr.bottom - rootY, width: hr.width, height: hr.height };
    // measure the text itself (a range), not the block boxes, which span the hero
    heroR = small ? 0 : Math.max(0, ...['.dqw-h1a', '.dqw-h1b', '.dqw-lede', '.dqw-envs'].map((q) => {
      const el = heroEl.querySelector(q); if (!el) return 0;
      const rg = document.createRange(); rg.selectNodeContents(el);
      return rg.getBoundingClientRect().right - rootX;
    }));
    const contentR = hs.right - 24;
    dim = small || hs.right - heroR < 320;
    if (dim) {
      // stacked: the hero keeps a stage of its own under the text
      const stage = parseFloat(getComputedStyle(heroSec).paddingBottom) || hs.height * 0.4;
      GX = hs.left + hs.width * 0.5;
      GY = hs.bottom - stage * 0.49;
      S = Math.min(hs.width * 0.1, stage * 0.142);
    } else {
      const free = hs.right - heroR;
      GX = heroR + free * 0.5;
      GY = hs.top + hs.height * 0.515;
      // the whole dial, outer ring included, stays clear of the copy and the suites bar
      S = Math.min(hs.height * 0.131, free * 0.107, hs.width * 0.063);
    }
    S = Math.max(S, 1);
    const topLimit = Math.max(16, hs.top + 24);
    const h = Math.max(1, Math.ceil(hs.bottom));
    const left = dim ? 0 : Math.max(0, Math.floor(heroR - 48 * Z));
    if (left !== sceneLeft || sky.style.width !== W + 'px' || h !== H) {
      sceneLeft = left;
      H = h; devW = devH = 0;
      sky.style.width = W + 'px';
      sky.style.height = cv.style.height = H + 'px';
      cv.style.left = sceneLeft + 'px';
      cv.style.width = W - sceneLeft + 'px';
    }
    sky.style.setProperty('--radius', S + 'px');
    rowsEl.style.width = W / Z + 'px';
    rowsEl.style.height = H / Z + 'px';
    sky.style.setProperty('--gx', ((GX / Math.max(1, W)) * 100).toFixed(2) + '%');
    sky.style.setProperty('--gy', ((GY / Math.max(1, H)) * 100).toFixed(2) + '%');
    heroSec.style.setProperty('--copy-edge', (dim ? hs.width * 0.36 : heroR - hs.left) / Z + 'px');
    sendLayout({ W, H, Z, GX, GY, S, dim, topLimit, heroR, contentR, sceneLeft });
    layoutRecords();
  }

  let resizeQueued = 0;
  const queueResize = () => {
    if (resizeQueued || destroyed) return;
    resizeQueued = requestAnimationFrame(() => {
      resizeQueued = 0;
      if (!destroyed) resize();
    });
  };

  // ---------------------------------------------------------------- record cards (DOM)
  // Three per level, each crossing the gate once a lap. The browser animates them
  // on the compositor; the renderer draws the short beam at the crossing from
  // the same paths and clock.
  const fieldWidths = { row: 262, pair: 196, id: 120, tiny: 88 };
  const canAnimate = typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
  const samples = [];
  let recordLayout = '', recordsRunning = false;
  if (canAnimate) {
    for (const level of [-1, 0, 1]) {
      for (let i = 0; i < 3; i++) {
        const el = document.createElement('div');
        el.className = 'dqw-rc' + (level ? ' is-secondary' : '');
        el.innerHTML = '<b></b><span class="f"></span><span class="f"></span><i class="st"></i>';
        rowsEl.appendChild(el);
        el.style.visibility = 'hidden';
        samples.push({ el, cells: el.children, level, offset: i + 1 + level * 0.331, lap: -1, step: -1, anim: null, record: null, path: null });
      }
    }
  }

  // real tables and rules from the latest runs. With none (still loading, or no
  // access) the cards stay out: nothing made up ever goes through the gate.
  let realRecords = [];
  let realNext = 0;
  // the suite under the pointer sends its own tables and rules through the gate
  const nextRecord = () => {
    if (!realRecords.length) return null;
    const want = suites[hoverSuite]?.value;
    const own = want ? realRecords.filter((r) => r.suite === want) : null;
    const pool = own && own.length ? own : realRecords;
    return pool[realNext++ % pool.length];
  };
  // new records (data arrived, or the lit suite changed) only take over a card while it is out of sight
  const restock = () => { for (const slot of samples) slot.stale = true; };
  function writeRecord(slot, lap, step, phase) {
    const hidden = Math.abs(phase) < 0.19 || Math.abs(phase) > 1.13;
    if (slot.stale && hidden) { slot.stale = false; slot.lap = -1; }
    if (slot.lap === lap && slot.step === step) return;
    const c = slot.cells;
    if (lap !== slot.lap) {
      const had = !!slot.record;
      slot.record = nextRecord();
      slot.lap = lap;
      slot.el.style.visibility = slot.record ? '' : 'hidden';
      if (had !== !!slot.record) sendRows();
      if (slot.record) c[0].textContent = slot.record.id;
    }
    const r = slot.record;
    if (!r) return;
    const clean = step > 0, v = r.verdict;
    slot.el.classList.toggle('is-clean', clean);
    slot.el.classList.toggle('is-warn', clean && v === 'warn');
    slot.el.classList.toggle('is-bad', clean && v === 'bad');
    c[1].textContent = r.c1[clean ? 1 : 0];
    // the result cell takes the record's verdict; context stays calm unless the record passed
    c[1].className = clean ? `f ${v}` : 'f in';
    c[2].textContent = r.c2[clean ? 1 : 0];
    c[2].className = clean ? (v === 'ok' ? 'f ok' : 'f ctx') : 'f in';
    c[3].className = 'st ' + (step === 0 ? 'raw' : step === 1 ? 'run' : v);
    slot.step = step;
  }
  function layoutRecords() {
    if (!samples.length) return;
    const key = [W, H, Z, GX, GY, S, heroR].join('/');
    if (recordLayout === key) return;
    recordLayout = key;
    const compact = W < 560;
    // inbound cards keep a clear gap from the headline; outbound ones may run to the edge
    const extent = dim ? Math.min(W - GX, GX) - 4 * Z : Math.min(W - GX - 10 * Z, GX - heroR - 36 * Z);
    for (const slot of samples) {
      const { level, el } = slot;
      const rim = S * (level ? 1.8 : 1.97);
      const gap = (extent - rim) / Z;
      const format = !level && gap > 300 ? 'row' : level !== 1 && gap > 220 ? 'pair' : compact ? 'tiny' : 'id';
      const width = fieldWidths[format] * Z;
      const path = (slot.path = { level, width, rim, extent, run: Math.max(6, extent - rim - width), compact });
      el.dataset.format = format;
      el.style.display = compact && !level ? 'none' : 'flex';
      const frames = [];
      for (let j = -57; j <= 57; j++) {
        const phase = j * 0.02, u = Math.abs(phase);
        const { x, y } = rowPosition(path, phase, GX, GY, S);
        const scale = smooth01((u - 0.083) / 0.257) * (1 - 0.085 * smooth01((u - 0.92) / 0.22));
        // held back until the card is about half size: a tiny scaled card reads as a smudge, not text.
        // The beam covers the crossing until then.
        const opacity = (level ? 0.89 : 1) * smooth01((u - 0.19) / 0.13) * smooth01((1.14 - u) / 0.208);
        const transform = `translate3d(${((x - width / 2) / Z).toFixed(3)}px,${(y / Z - 14).toFixed(3)}px,0) scale(${scale.toFixed(5)})`;
        frames.push({ offset: (phase + 1.5) / 3, transform, opacity });
      }
      frames.unshift({ ...frames[0], offset: 0 });
      frames.push({ ...frames[frames.length - 1], offset: 1 });
      if (slot.anim) slot.anim.effect.setKeyframes(frames);
      else {
        slot.anim = el.animate(frames, { duration: ROW_LAP_MS, iterations: Infinity, easing: 'linear', delay: -slot.offset * ROW_PERIOD_MS });
        slot.anim.pause();
        slot.anim.currentTime = 0;
      }
    }
    sendRows();
    sendClock();
    updateRows();
  }
  // the renderer draws a crossing beam only for cards that carry a record
  function sendRows() {
    if (!recordLayout) return;
    send({ t: 'rows', paths: samples.filter((s) => s.record).map((s) => ({ offset: s.offset, level: s.level, path: s.path })) });
  }
  const rowsTime = () => Number(samples[0]?.anim?.currentTime) || 0;
  // the renderer draws each card's beam from this clock, so the two never drift
  function sendClock() {
    if (samples[0]?.anim) send({ t: 'clock', at: rowsTime(), wall: wallNow(), running: recordsRunning });
  }
  function runRecords(playing) {
    if (playing === recordsRunning) return;
    recordsRunning = playing;
    for (const slot of samples) if (slot.anim) { if (playing) slot.anim.play(); else slot.anim.pause(); }
    sendClock();
  }

  // the cards fade in with the scene's boot and out on launch, on the same curves the renderer uses
  let boot = still ? 1 : firstVisit ? 0 : 0.45;
  let warp = 0, warpT = 0;
  function updateRows() {
    if (!samples.length || !samples[0].anim) return;
    const ig = 1 - Math.pow(1 - boot, 3);
    const alpha = ig * (1 - smooth01(warp / 0.32));
    const op = String(Math.round(alpha * 1000) / 1000);
    if (rowsEl.style.opacity !== op) rowsEl.style.opacity = op;
    const recordClock = rowsTime() / ROW_PERIOD_MS;
    for (const slot of samples) {
      const clock = recordClock + slot.offset;
      const lap = Math.floor(clock / 3);
      const phase = clock - lap * 3 - 1.5;
      writeRecord(slot, lap, phase < 0 ? 0 : phase < 0.29 ? 1 : 2, phase);
    }
  }

  // ---------------------------------------------------------------- pointer
  let ptr = null;   // latest move, sent once a frame
  const onPointerMove = (e) => {
    if (e.pointerType !== 'mouse') return;
    const lx = e.clientX - rootX, ly = e.clientY - rootY;
    const fr = frame.getBoundingClientRect();
    ptr = {
      t: 'ptr', lx, ly,
      mx: Math.min(1, Math.max(0, lx / Math.max(1, W))),
      my: Math.min(1, Math.max(0, (e.clientY - fr.top) / Math.max(1, VH))),
    };
  };
  const onPointerLeave = () => { ptr = null; send({ t: 'ptr', off: true }); };

  // ---------------------------------------------------------------- the page-side loop
  // Cheap: card text, card fade, pointer. The drawing loop lives with the renderer.
  let raf = 0, last = performance.now();
  const pacer = createPacer();
  const holds = new Set();
  function tick(now) {
    raf = 0;
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    boot = Math.min(1, boot + dt * 0.84);
    warp += (warpT - warp) * (1 - Math.exp(-dt * (warpT ? 1.7 : 7)));
    if (ptr) { send(ptr); ptr = null; }
    updateRows();
    if (local && pacer.tick(now)) local.draw(now);
    if (!still && !holds.size) raf = requestAnimationFrame(tick);
  }
  // The scene runs only while nothing holds it: tab hidden, hero out of view, launch curtain up.
  function hold(why, on) {
    if (on) holds.add(why); else holds.delete(why);
    const running = !still && !holds.size;
    if (worker) send({ t: 'run', on: running });
    if (recordLayout) runRecords(running);
    if (!running) { if (raf) { cancelAnimationFrame(raf); raf = 0; } return; }
    if (raf || destroyed) return;
    last = performance.now();
    if (local) { local.handle({ t: 'resume' }); pacer.reset(); }
    raf = requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- wiring
  const onScroll = () => measureRoot();
  const onVisibility = () => hold('hidden', document.hidden);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onPointerLeave);
  frame.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', queueResize);
  document.addEventListener('visibilitychange', onVisibility);

  const observers = [];
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(queueResize);
    ro.observe(root); ro.observe(heroSec); ro.observe(frame);
    observers.push(ro);
    // exact device pixels, fractional scaling included (125%, 150%)
    try {
      const dro = new ResizeObserver(([e]) => {
        const d = e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
        if (!d || (d.inlineSize === devW && d.blockSize === devH)) return;
        devW = d.inlineSize; devH = d.blockSize;
        if (lastLayout) sendLayout(lastLayout);
      });
      dro.observe(cv, { box: 'device-pixel-content-box' });
      observers.push(dro);
    } catch { /* Safari: rounding W * devicePixelRatio is exact there anyway */ }
  }
  if (window.IntersectionObserver) {
    const io = new IntersectionObserver(([e]) => hold('away', !e.isIntersecting));
    io.observe(heroSec);
    observers.push(io);
  }
  document.fonts?.ready?.then(queueResize);

  resize();
  if (document.hidden) holds.add('hidden');
  if (still) updateRows();
  else hold('start', false);

  // ---------------------------------------------------------------- api
  function setStillMode(v) {
    still = v;
    send({ t: 'still', on: v });
    if (still) {
      boot = 1; warp = warpT = 0;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (worker) send({ t: 'run', on: false });
      runRecords(false);
      updateRows();
    } else hold('motion', false);
  }

  return {
    /** suites: [{ value, name, shape }] in display order */
    setSuites(list) {
      suites = list || [];
      send({ t: 'suites', list: suites.map(({ name, shape }) => ({ name, shape })) });
    },
    /** Real records ({ id, suite, c1: [in, out], c2: [in, out], verdict }); empty hides the cards. */
    setRecords(list) {
      const next = (list || []).slice();
      for (let i = next.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [next[i], next[j]] = [next[j], next[i]]; }
      realRecords = next;
      realNext = 0;
      restock();
    },
    /** i: index into suites, -1 for none */
    setHover(i) {
      if (i === hoverSuite) return;
      hoverSuite = i;
      send({ t: 'hover', i, shape: i >= 0 ? suites[i]?.shape || 0 : 0 });
      if (realRecords.length) restock();
    },
    /** What the caption says when no suite is lit, e.g. the engine's status. */
    setIdleLabel(text, alert) { send({ t: 'idle', text, alert }); },
    setStill(v) {
      const next = !!v;
      if (next !== still) setStillMode(next);
    },
    /** Dive into the gate. Returns the gate centre in viewport px, or null when it isn't on screen. */
    launch() {
      warpT = still || dim ? 0 : 1;
      send({ t: 'launch' });
      const x = GX + rootX, y = GY + rootY;
      const fr = frame.getBoundingClientRect();
      const onScreen = !dim && y > fr.top && y < fr.bottom && x > fr.left && x < fr.right;
      return onScreen ? { x, y } : null;
    },
    cancelLaunch() {
      warpT = 0;
      send({ t: 'cancel' });
      hold('launch', false);
    },
    /** Stop drawing behind a full-screen curtain. */
    freeze() { hold('launch', true); },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf); raf = 0;
      cancelAnimationFrame(resizeQueued); resizeQueued = 0;
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', onPointerLeave);
      frame.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', queueResize);
      document.removeEventListener('visibilitychange', onVisibility);
      observers.forEach((ob) => ob.disconnect());
      for (const slot of samples) { slot.anim?.cancel(); slot.el.remove(); }
      worker?.terminate();
      cv.remove();
    },
  };
}
