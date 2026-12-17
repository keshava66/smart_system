import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BreadcrumbSlot } from '../../components/Breadcrumbs';
import { NARROW, useMediaQuery } from '../../hooks/useMediaQuery';
import { apiFetch } from '../../utils/apiClient';
import { useReducedMotion } from '../../utils/motion';
import { usePerfTier } from '../../utils/perfTier';
import { createGateScene } from './gateScene';
import { pad } from './gateMath';
import { SAFETY_RATES, SUITES, chevronIcon, logo } from './suites';
import { latestRunLabel, loadingSuites, suiteStats, toRecords, useWelcomeData } from './welcomeData';
import './dqeWelcome.css';

// ─── Engine status ────────────────────────────────────────────────────────────
// Polls /health while the picker is up. 'checking' until the first answer.
const HEALTH_POLL_MS = 60_000;
const useEngineHealth = () => {
  const [status, setStatus] = useState('checking');
  useEffect(() => {
    let alive = true;
    let timer;
    const check = async () => {
      try {
        const res = await apiFetch('/health');
        const body = res.ok ? await res.json().catch(() => ({})) : null;
        if (!alive) return;
        if (!body) setStatus('offline');
        else setStatus(body.database && body.database.ok === false ? 'degraded' : 'online');
      } catch {
        if (alive) setStatus('offline');
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = setTimeout(async () => { await check(); schedule(); }, HEALTH_POLL_MS);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') { check(); schedule(); } };
    check();
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  return status;
};

const ENGINE_STATUS = {
  checking: { label: 'Checking engine', tone: 'checking' },
  online: { label: 'Engine online', tone: 'online' },
  degraded: { label: 'Database degraded', tone: 'degraded' },
  offline: { label: 'Engine offline', tone: 'offline' },
};

const EngineBadge = ({ status, still }) => (
  <div className={`dqw-badge is-${status.tone}${still ? ' is-still' : ''}`}>
    <span className="dqw-badge-dot" aria-hidden="true" />
    <span role="status" aria-live="polite">{status.label}</span>
  </div>
);

const MaskIcon = ({ src, className }) => (
  <span className={`dqw-ico ${className || ''}`} style={{ '--icon': `url("${src}")` }} aria-hidden="true" />
);

// Counts up to a real figure once it arrives. Tabular digits, so nothing shifts as it counts.
const CountUp = ({ value, decimals = 0, still }) => {
  const [shown, setShown] = useState(still ? value : 0);
  const from = useRef(0);
  useEffect(() => {
    if (still) { from.current = value; setShown(value); return undefined; }
    const start = performance.now(), a = from.current, dur = 1100;
    let id = requestAnimationFrame(function tick() {
      const t = Math.min(1, (performance.now() - start) / dur), e = 1 - Math.pow(1 - t, 4);
      // a new figure mid-count carries on from where the old one got to
      from.current = t < 1 ? a + (value - a) * e : value;
      setShown(from.current);
      if (t < 1) id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
  }, [value, still]);
  return Number(shown).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
};

const isTyping = () => {
  const el = document.activeElement;
  return !!el && (/INPUT|TEXTAREA|SELECT/.test(el.tagName) || el.isContentEditable);
};

// Launch timeline, ms: the camera dives, the curtain wipes open from the gate,
// and once it covers the page the suite opens underneath it.
const WIPE_AT = 90;
const FREEZE_AT = 380;
const OPEN_AT = 560;

/*
 * Tiny diagrams, one per suite, each showing what the suite does. Quiet until
 * the card is lit. Drawn 1:1 on a 60 x 30 grid: fills on whole units and 1px
 * strokes on half units, so every edge lands on the pixel grid.
 */

const it = () => (
  <>
    <line className="base" x1="0" y1="29.5" x2="60" y2="29.5" />
    <line className="tgt" x1="0" y1="3.5" x2="60" y2="3.5" />
    <g className="bars">
      {[0.55, 0.85, 0.4, 0.95, 0.62, 0.78].map((s, i) => (
        <rect key={i} x={2 + i * 10} y="4" width="6" height="25" rx="1" style={{ '--s': s, '--d': `${i * 45}ms` }} />
      ))}
    </g>
  </>
);

const PAIRS = [[4.5, 11.5], [11.5, 25.5], [18.5, 4.5], [25.5, 18.5]];
const link = (a, b) => `M7 ${a} C30 ${a} 30 ${b} 53 ${b}`;
const dv = () => (
  <>
    {PAIRS.map(([a, b], i) => <path key={`l${i}`} className="ln0" d={link(a, b)} />)}
    {PAIRS.map(([a, b], i) => <path key={`k${i}`} className="lk" d={link(a, b)} style={{ '--d': `${i * 90}ms` }} />)}
    {PAIRS.map(([a, b], i) => <path key={`f${i}`} className="fl" d={link(a, b)} style={{ animationDelay: `${-i * 0.35}s` }} />)}
    {[4.5, 11.5, 18.5, 25.5].map((y) => (
      <g key={y}><circle className="dot" cx="5" cy={y} r="2" /><circle className="dot" cx="55" cy={y} r="2" /></g>
    ))}
  </>
);

const NODES = [[6.5, 15], [23.5, 5.5], [23.5, 24.5], [40, 15], [55, 6.5]];
const EDGES = [[0, 1], [0, 2], [1, 3], [2, 3], [3, 4]];
const seg = ([a, b]) => `M${NODES[a][0]} ${NODES[a][1]}L${NODES[b][0]} ${NODES[b][1]}`;
const bdc = () => (
  <>
    {EDGES.map((e, i) => <path key={`l${i}`} className="ln0" d={seg(e)} />)}
    {EDGES.map((e, i) => <path key={`k${i}`} className="lk" d={seg(e)} style={{ '--d': `${i * 80}ms` }} />)}
    {EDGES.map((e, i) => <path key={`f${i}`} className="fl" d={seg(e)} style={{ animationDelay: `${-i * 0.3}s` }} />)}
    {NODES.map(([x, y], i) => <circle key={`n${i}`} className="nd" cx={x} cy={y} r="3" style={{ '--d': `${i * 80}ms` }} />)}
  </>
);

// three open issues that turn fixed when the card lights
const BAD = { 3: 0, 9: 1, 16: 2 };
const ind = () => {
  const cells = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 7; c++) {
      const i = r * 7 + c;
      cells.push(i in BAD
        ? <rect key={i} className="bad" x={c * 9} y={r * 11} width="6" height="8" rx="1.25" style={{ '--d': `${BAD[i] * 140}ms` }} />
        : <rect key={i} className="cell" x={c * 9} y={r * 11} width="6" height="8" rx="1.25" />);
    }
  }
  return <>{cells}</>;
};


const safety = () => (
  <>
    {SAFETY_RATES.map((s, i) => (
      <g key={i}>
        <rect className="hb0" x="0" y={5 + i * 8} width="28" height="3" rx="1.5" />
        <rect className="hb" x="0" y={5 + i * 8} width="28" height="3" rx="1.5" style={{ '--s': s, '--d': `${i * 70}ms` }} />
      </g>
    ))}
    <circle className="trk" cx="47" cy="14.5" r="11.5" />
    <circle className="arc" cx="47" cy="14.5" r="11.5" transform="rotate(-90 47 14.5)" />
  </>
);

const VIZ = { IT_Checks: it, Data_Validation: dv, Business_defined_checks: bdc, IND_CTA_DQ: ind, Safety_DQ: safety };

function SuiteViz({ suite }) {
  const Draw = VIZ[suite];
  if (!Draw) return null;
  return (
    <svg className="dqw-viz" viewBox="0 0 60 30" aria-hidden="true" focusable="false" data-viz={suite}>
      <Draw />
    </svg>
  );
}

/**
 * The Data Quality Engine's front door.
 * @param {string[]} checks   suites this person can open, in picker order
 * @param {(check: string) => void} onOpen
 * @param {(check: string) => void} onPreload  fetch a suite's code ahead of the click
 * @param {(curtain: object|null) => void} onCurtain  raise, or drop (null), the launch curtain
 */
export default function DqeWelcome({ checks, onOpen, onPreload, onCurtain }) {
  const reduced = useReducedMotion();
  const tier = usePerfTier();
  const narrow = useMediaQuery(NARROW);
  const health = useEngineHealth();
  const live = useWelcomeData();
  const stats = useMemo(() => suiteStats(live), [live]);
  const loading = useMemo(() => loadingSuites(live), [live]);
  const asOf = latestRunLabel(live);
  const engineStatus = ENGINE_STATUS[health];
  // the portal's "Reduce motion" setting, or a machine too slow to animate, holds everything still
  const still = reduced || tier === 'min';
  // once motion stops, the entrance animations must not replay when it resumes
  const [settled, setSettled] = useState(still);
  useEffect(() => { if (still) setSettled(true); }, [still]);

  const list = useMemo(() => checks.filter((c) => SUITES[c]).map((c) => ({ value: c, ...SUITES[c] })), [checks]);
  const [lit, setLit] = useState(-1);
  const [launching, setLaunching] = useState(-1);
  const [announce, setAnnounce] = useState('');

  const frameRef = useRef(null);
  const rootRef = useRef(null);
  const skyRef = useRef(null);
  const canvasRef = useRef(null);
  const rowsRef = useRef(null);
  const heroRef = useRef(null);
  const copyRef = useRef(null);
  const listRef = useRef(null);
  const sceneRef = useRef(null);
  const litRef = useRef(-1);
  const busyRef = useRef(false);
  const offTimer = useRef(0);
  const timers = useRef([]);
  const stillRef = useRef(still);
  stillRef.current = still;

  // ── the scene ──
  useLayoutEffect(() => {
    const scene = createGateScene({
      root: rootRef.current, frame: frameRef.current, sky: skyRef.current, slot: canvasRef.current,
      rows: rowsRef.current, hero: heroRef.current, copy: copyRef.current,
      still: stillRef.current, lite: tier !== 'full',
    });
    sceneRef.current = scene;
    return () => { scene?.destroy(); sceneRef.current = null; };
    // one scene per visit; tier and motion changes are pushed in below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { sceneRef.current?.setStill(still); }, [still]);
  // real tables and rules from the latest runs ride through the gate
  useEffect(() => { sceneRef.current?.setRecords(toRecords(live)); }, [live]);
  // the gate's caption tells the truth when the engine isn't healthy
  useEffect(() => {
    const down = health === 'offline' || health === 'degraded';
    sceneRef.current?.setIdleLabel(down ? engineStatus.label : 'Validation gate', down);
  }, [health, engineStatus.label]);
  useEffect(() => { sceneRef.current?.setSuites(list.map((s) => ({ value: s.value, name: s.name, shape: s.shape }))); }, [list]);
  useEffect(() => {
    sceneRef.current?.setHover(lit);
    rowsRef.current?.style.setProperty('--acc', lit >= 0 ? list[lit]?.color || 'var(--ink)' : 'var(--ink)');
  }, [lit, list]);

  const light = useCallback((i) => { litRef.current = i; setLit(i); }, []);

  // the card that stays lit when nothing new happens: keyboard focus, else a real mouse over it
  const restingSuite = useCallback(() => {
    const btns = [...(listRef.current?.querySelectorAll('.dqw-suite') || [])];
    const canHover = window.matchMedia?.('(hover: hover)').matches;
    const el = btns.find((b) => b === document.activeElement && b.matches(':focus-visible'))
      || (canHover && listRef.current?.querySelector('.dqw-suite:hover'));
    return el ? btns.indexOf(el) : -1;
  }, []);

  const on = useCallback((i) => {
    clearTimeout(offTimer.current);
    if (!busyRef.current) light(i);
    onPreload?.(list[i]?.value);
  }, [light, list, onPreload]);
  // moving from one card to the next must not flash the gate back to idle
  const off = useCallback((i) => {
    clearTimeout(offTimer.current);
    offTimer.current = setTimeout(() => {
      if (litRef.current === i && !busyRef.current) light(restingSuite());
    }, 90);
  }, [light, restingSuite]);

  // ── launch: dive into the gate, wipe, then open the suite ──
  const clearTimers = () => { timers.current.forEach(clearTimeout); timers.current = []; };
  const launch = useCallback((i) => {
    const suite = list[i];
    if (!suite || busyRef.current) return;
    busyRef.current = true;
    clearTimeout(offTimer.current);
    light(i);
    setLaunching(i);
    setAnnounce(`Opening ${suite.name}`);
    if (stillRef.current) { onOpen(suite.value); return; }
    const scene = sceneRef.current;
    const gate = scene?.launch();
    const fr = frameRef.current.getBoundingClientRect();
    let x = gate?.x, y = gate?.y;
    if (!gate) {
      const card = listRef.current?.children[i]?.getBoundingClientRect();
      x = card ? card.left + card.width / 2 : fr.left + fr.width / 2;
      y = card ? card.top + card.height / 2 : fr.top + fr.height / 2;
    }
    const curtain = {
      rect: { top: fr.top, left: fr.left, width: fr.width, height: fr.height },
      x: `${Math.min(100, Math.max(0, ((x - fr.left) / fr.width) * 100))}%`,
      y: `${Math.min(100, Math.max(0, ((y - fr.top) / fr.height) * 100))}%`,
      num: pad(i + 1), name: suite.name,
    };
    timers.current.push(setTimeout(() => onCurtain?.({ ...curtain, phase: 'in' }), WIPE_AT));
    timers.current.push(setTimeout(() => scene?.freeze(), FREEZE_AT));
    timers.current.push(setTimeout(() => onOpen(suite.value), OPEN_AT));
  }, [list, light, onOpen, onCurtain]);

  const cancelLaunch = useCallback(() => {
    if (!busyRef.current) return;
    clearTimers();
    busyRef.current = false;
    sceneRef.current?.cancelLaunch();
    onCurtain?.(null);
    setLaunching(-1);
    setAnnounce('');
    light(restingSuite());
  }, [light, restingSuite, onCurtain]);

  useEffect(() => () => { clearTimers(); clearTimeout(offTimer.current); }, []);

  // ── keyboard: 1 to N opens a suite; Esc backs out of a launch ──
  useEffect(() => {
    const onKey = (e) => {
      if (busyRef.current) {
        if (e.key === 'Escape' || e.key === 'Tab') cancelLaunch();
        return;
      }
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.repeat || isTyping()) return;
      if (document.querySelector('dialog[open]')) return;
      if (!/^[1-9]$/.test(e.key)) return;
      const i = Number(e.key) - 1;
      if (i >= list.length) return;
      e.preventDefault();
      // light the card first, so a key press reads the same as a click
      listRef.current?.children[i]?.querySelector('button')?.focus({ preventScroll: true });
      launch(i);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list.length, launch, cancelLaunch]);

  // ── live suite diagrams: small changes every 1.5 s while the bar is in view ──
  useEffect(() => {
    const host = listRef.current;
    if (!host || still || launching >= 0) return undefined;
    let visible = true;
    let step = 0;
    const tick = () => {
      if (document.hidden || !visible) return;
      const viz = (v) => host.querySelector(`[data-viz="${v}"]`);
      const first = host.querySelector('.dqw-viz');
      if (!first || getComputedStyle(first).display === 'none') return;
      viz('IT_Checks')?.querySelectorAll('.bars rect').forEach((b) => b.style.setProperty('--s', (0.35 + Math.random() * 0.6).toFixed(2)));
      const nds = viz('Business_defined_checks')?.querySelectorAll('.nd');
      if (nds?.length) { nds.forEach((n) => n.classList.remove('hit')); nds[step % nds.length].classList.add('hit'); }
      const cells = viz('IND_CTA_DQ')?.querySelectorAll('.cell');
      if (cells?.length) {
        cells.forEach((c) => {
          if (c.classList.contains('ok')) c.classList.remove('ok');
          else if (c.classList.contains('flag')) { c.classList.remove('flag'); c.classList.add('ok'); }
        });
        cells[(Math.random() * cells.length) | 0].classList.add('flag');
      }
      viz('Safety_DQ')?.querySelectorAll('.hb').forEach((b, k) => b.style.setProperty('--s', (SAFETY_RATES[k] + (Math.random() - 0.5) * 0.18).toFixed(2)));
      step++;
    };
    const id = setInterval(tick, 1500);
    let io;
    if (window.IntersectionObserver) {
      io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; });
      io.observe(host);
    }
    return () => { clearInterval(id); io?.disconnect(); };
  }, [still, launching]);

  const year = new Date().getFullYear();
  const keysHint = list.length > 1;

  return (
    <div className="dqw-frame" ref={frameRef}>
      <div
        ref={rootRef}
        className={`dqw${settled ? ' is-settled' : ''}${still ? ' is-still' : ''}`}
        style={{ '--n': list.length }}
      >
        {!narrow && <BreadcrumbSlot><EngineBadge status={engineStatus} still={still} /></BreadcrumbSlot>}

        <div className="dqw-sky" ref={skyRef} aria-hidden="true" />
        {/* the scene adds its own canvas here: a canvas handed to a worker can never be used again,
            so each mount (StrictMode mounts twice) gets a fresh one */}
        <div className="dqw-scene-slot" ref={canvasRef} aria-hidden="true" />
        <div className="dqw-rows" ref={rowsRef} aria-hidden="true" />

        <div className="dqw-app">
          <section className="dqw-hero" ref={heroRef} aria-labelledby="dqw-title">
            <img className="dqw-logo" src={logo} alt="GRA SmartHub" width="190" height="50" draggable={false} />
            <div className="dqw-hero-main" ref={copyRef}>
              <p className="dqw-eyebrow"><i aria-hidden="true" />Data Quality Suite</p>
              <h1 id="dqw-title" className="dqw-h1" aria-label="Data Quality Engine">
                <span className="dqw-ln" aria-hidden="true"><span className="dqw-h1a">Data Quality</span></span>
                <span className="dqw-ln dqw-ln-b" aria-hidden="true"><span className="dqw-h1b">Engine.</span></span>
              </h1>
              <p className="dqw-lede">
                Validate source-to-target data, run IT and business checks, and monitor IND/CTA and Safety quality.
              </p>
              <ul className="dqw-envs" aria-label="Environments">
                <li className="dqw-envs-label" aria-hidden="true">Environments</li>
                <li className="dqw-env"><i style={{ background: '#69d0ff' }} />DEV</li>
                <li className="dqw-env"><i style={{ background: '#0f68b2' }} />QA</li>
                <li className="dqw-env"><i style={{ background: '#328714' }} />PRD</li>
              </ul>
            </div>
          </section>

          <section className="dqw-bar" aria-labelledby="dqw-suites-title">
            <div className="dqw-bar-h">
              <div>
                <p className="dqw-kicker">Validation Suite</p>
                <h2 id="dqw-suites-title">Choose your check type</h2>
              </div>
              {keysHint && (
                <p className="dqw-keys" aria-hidden="true">
                  Press <kbd>1</kbd> to <kbd>{list.length}</kbd> to open a suite
                </p>
              )}
            </div>
            <ol className={`dqw-suites${still || launching >= 0 ? ' is-paused' : ''}`} ref={listRef}>
              {list.map((s, i) => (
                <li key={s.value} style={{ animationDelay: `${0.36 + i * 0.045}s` }}>
                  <button
                    type="button"
                    className={`dqw-suite${lit === i ? ' is-on' : ''}`}
                    style={{ '--c': s.color }}
                    aria-keyshortcuts={keysHint && i < 9 ? String(i + 1) : undefined}
                    aria-labelledby={`dqw-s${i}n${s.beta ? ` dqw-s${i}b` : ''}`}
                    aria-describedby={`dqw-s${i}d${stats[s.value] ? ` dqw-s${i}x` : ''}`}
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') on(i); }}
                    onPointerLeave={() => off(i)}
                    onPointerCancel={() => off(i)}
                    onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) on(i); }}
                    onBlur={() => off(i)}
                    onClick={() => launch(i)}
                  >
                    <span className="dqw-top">
                      <span className="dqw-num" aria-hidden="true">{pad(i + 1)}</span>
                      <SuiteViz suite={s.value} />
                    </span>
                    <span className="dqw-name">
                      <MaskIcon src={s.icon} className="dqw-name-ico" />
                      <span className="dqw-nt">
                        <span id={`dqw-s${i}n`}>{s.name}</span>
                        {s.beta && <span className="dqw-beta" id={`dqw-s${i}b`}>Beta</span>}
                      </span>
                    </span>
                    <span className="dqw-desc" id={`dqw-s${i}d`}>{s.desc}</span>
                    {stats[s.value] ? (
                      <span className={`dqw-stat is-${stats[s.value].tone}`} id={`dqw-s${i}x`}>
                        <b><CountUp value={stats[s.value].value} decimals={stats[s.value].decimals} still={still} />{stats[s.value].suffix}</b>
                        <span>{stats[s.value].label}</span>
                      </span>
                    ) : loading.has(s.value) ? (
                      <span className="dqw-stat is-loading" aria-hidden="true"><b /><span /></span>
                    ) : null}
                    <MaskIcon src={chevronIcon} className="dqw-chev" />
                  </button>
                </li>
              ))}
            </ol>
            <div className="dqw-foot">
              <p className="dqw-legal">
                Confidential · Internal Use Only · © {year} Regulatory Integrated Data · Johnson &amp; Johnson
              </p>
              {live && Object.keys(stats).length > 0 && (
                <p className="dqw-asof">
                  <i aria-hidden="true" />
                  Latest results{asOf ? ` · IT Checks updated ${asOf}` : ''}
                </p>
              )}
            </div>
          </section>
        </div>

        <p className="dqw-sr" role="status">{announce}</p>
      </div>

    </div>
  );
}

/*
 * The wipe between the welcome screen and a suite. It opens from the gate,
 * stays up while the suite mounts underneath, then fades to show it. It lives
 * in DQEngine (which stays mounted when ?check= changes), so it outlasts the
 * welcome screen that started it.
 *
 * phase: 'in' wipes open, 'out' fades away, 'back' closes towards the gate (cancelled).
 * Rendered into <body>: the welcome's scroll box is a size container, which
 * would trap position: fixed inside it.
 */
export function LaunchCurtain({ curtain, onGone }) {
  const [open, setOpen] = useState(false);
  const { phase, rect, x, y, num, name } = curtain;

  // start closed, open on the next frame so the clip-path transition runs
  useEffect(() => {
    if (phase !== 'in') return undefined;
    let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => setOpen(true)); });
    return () => cancelAnimationFrame(id);
  }, [phase]);

  useEffect(() => {
    if (phase === 'in') return undefined;
    if (phase === 'back') setOpen(false);
    const t = setTimeout(onGone, phase === 'out' ? 380 : 460);
    return () => clearTimeout(t);
  }, [phase, onGone]);

  const cls = `dqw-launch${open || phase === 'out' ? ' is-on' : ''}${phase === 'out' ? ' is-out' : ''}`;
  return createPortal(
    <div
      className={cls}
      aria-hidden="true"
      style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height, '--lx': x, '--ly': y }}
    >
      <div className="dqw-launch-num">{num}</div>
      <div className="dqw-launch-tag">{num} / OPENING</div>
      <div className="dqw-launch-name">{name}</div>
      <div className="dqw-launch-prog"><i /></div>
    </div>,
    document.body,
  );
}
