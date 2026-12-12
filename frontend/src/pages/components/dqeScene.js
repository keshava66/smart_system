// The validation gate behind the DQ Engine welcome screen: a 3D point cloud on a
// 2D canvas. Records stream in from the left, get checked at the gate and leave
// clean on the right; the core inside the gate takes the shape of the suite under
// the pointer. A handful of records carry real-looking rows (DOM text, so they stay
// sharp) whose values flip from raw to clean once they pass.
//
// Everything is in hero coordinates: the canvas covers the hero section and
// scrolls with it.

const rnd = (a, b) => a + Math.random() * (b - a);
const pad = (n) => String(n).padStart(2, '0');
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const rgb = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
const smooth01 = (t) => { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// Which core shape each suite gets. 0 is the idle sphere.
const SHAPE_OF = { IT_Checks: 1, Data_Validation: 2, Business_defined_checks: 3, IND_CTA_DQ: 4, Safety_DQ: 5 };
const RULES = 3, SHIELD = 5;

// Light page: normal blending and ink strokes. Additive glow would wash out to white.
const RED = hex('#eb1700'), BLUE = hex('#0f68b2'), INK = hex('#312c2a');
const FLAG = RED, RAW = hex('#a39992'), DIRTY = hex('#ff6017'), CORE = hex('#81766f');
const CORE_COLS = [CORE, BLUE, FLAG]; // plain, scanned or signalled, flagged
const CORE_ALPHA = [0.18, 0.34, 0.56, 0.85];
// chips: raw, raw dim, dirty, null, validated, flag, failing field
const CHIP_RGB = [CORE, hex('#cbc4bc'), DIRTY, CORE, CORE, FLAG, hex('#9e0000')];
const CHIP_BOOST = [0.9, 0.9, 1, 0.22, 0.5, 1, 1], CHIP_AL = [0.22, 0.4, 0.62, 0.85];

const RG = 2.1;        // gate radius
const CORE_R = 1.3;
const X0 = -15, X1 = 13; // where records enter and leave
const FLOOR_Y = -3.6;
const BUCKETS = 5;
const KINDS = ['raw', 'dirty', 'clean', 'flag'];
const CHIP_COLS = 7;
const VALIDATE_T = 0.32;  // seconds for the clean sweep to cross a chip
const CARD_H = 26, FLIP_T = 0.9, FLIP_DELAY = 0.35;
const MAX_CARDS = 5, MAX_CARDS_LITE = 3;
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
const RULE_W = [0.5, 0.6, 1.15, 0.6, 0.9]; // point size per rule-network kind

// even points on a sphere (fibonacci), j of n
const fib = (j, n) => { const y = 1 - (j + 0.5) / n * 2, r = Math.sqrt(1 - y * y), a = j * 2.399963; return [Math.cos(a) * r, y, Math.sin(a) * r]; };

/* Business Defined Checks: 12 rule nodes on an icosahedron, joined by great-circle
   arcs and wired by spokes to a core. Kinds: 0 dust, 1 core, 2 node, 3 spoke, 4 arc.
   Built once per point count: the nearest-point hand-off below is O(n²). */
const ruleCache = new Map();
function ruleNetwork(CN) {
  if (ruleCache.has(CN)) return ruleCache.get(CN);
  const V = [[0, 1, 0]];
  for (let k = 0; k < 5; k++) V.push([Math.cos(k * 1.2566) * 0.8944, 0.4472, Math.sin(k * 1.2566) * 0.8944]);
  for (let k = 0; k < 5; k++) V.push([Math.cos((k + 0.5) * 1.2566) * 0.8944, -0.4472, Math.sin((k + 0.5) * 1.2566) * 0.8944]);
  V.push([0, -1, 0]);
  // tipped a little, so the spin reads as a slow precession, not a turntable
  for (const v of V) {
    const y = v[1] * Math.cos(0.38) - v[2] * Math.sin(0.38); v[2] = v[1] * Math.sin(0.38) + v[2] * Math.cos(0.38); v[1] = y;
    const x = v[0] * Math.cos(0.22) - v[1] * Math.sin(0.22); v[1] = v[0] * Math.sin(0.22) + v[1] * Math.cos(0.22); v[0] = x;
  }
  const E = [];
  for (let k = 0; k < 5; k++) {
    const u = 1 + k, l = 6 + k;
    E.push([0, u], [u, 1 + (k + 1) % 5], [u, l], [u, 6 + (k + 4) % 5], [l, 6 + (k + 1) % 5], [11, l]);
  }
  const adj = V.map(() => []);
  E.forEach(([a, b], e) => { adj[a].push(e); adj[b].push(e); });

  const T = []; // [x, y, z, kind, element, u]
  const nArc = Math.round(CN * 0.02), nNode = Math.round(CN * 0.0085), nSpoke = Math.round(CN * 0.013), nCore = Math.round(CN * 0.12);
  E.forEach(([a, b], e) => {
    const A = V[a], B = V[b], om = Math.acos(A[0] * B[0] + A[1] * B[1] + A[2] * B[2]), so = Math.sin(om);
    for (let j = 0; j < nArc; j++) {
      const u = 0.07 + 0.86 * j / (nArc - 1), p = Math.sin((1 - u) * om) / so, q = Math.sin(u * om) / so;
      T.push([A[0] * p + B[0] * q, A[1] * p + B[1] * q, A[2] * p + B[2] * q, 4, e, u]);
    }
  });
  V.forEach((v, n) => {
    for (let j = 0; j < nNode; j++) { const f = fib(j, nNode); T.push([v[0] + f[0] * 0.055, v[1] + f[1] * 0.055, v[2] + f[2] * 0.055, 2, n, 0]); }
    for (let j = 0; j < nSpoke; j++) { const u = j / (nSpoke - 1), r = 0.25 + u * 0.66; T.push([v[0] * r, v[1] * r, v[2] * r, 3, n, u]); }
  });
  for (let j = 0; j < nCore; j++) { const f = fib(j, nCore), r = 0.15 * Math.cbrt(0.08 + 0.92 * ((j * 0.618034) % 1)); T.push([f[0] * r, f[1] * r, f[2] * r, 1, 0, 0]); }
  const rest = CN - T.length;
  for (let j = 0; j < rest; j++) { const f = fib(j, rest); T.push([f[0] * 1.02, f[1] * 1.02, f[2] * 1.02, 0, 0, 0]); }

  // each target goes to the nearest free point of the idle sphere, so the morph
  // condenses the orb instead of scrambling it
  const idle = new Float32Array(CN * 3);
  for (let i = 0; i < CN; i++) idle.set(fib(i, CN), i * 3);
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const inner = (t) => t[3] === 1 || t[3] === 3;
  const order = shuffle(T.filter((t) => !inner(t))).concat(shuffle(T.filter(inner)));
  const free = new Uint8Array(CN).fill(1);
  const pos = new Float32Array(CN * 3), kind = new Uint8Array(CN), el = new Uint8Array(CN), u = new Float32Array(CN);
  for (const t of order) {
    let best = 0, bd = 1e9;
    for (let i = 0; i < CN; i++) {
      if (!free[i]) continue;
      const dx = idle[i * 3] - t[0], dy = idle[i * 3 + 1] - t[1], dz = idle[i * 3 + 2] - t[2], d = dx * dx + dy * dy + dz * dz;
      if (d < bd) { bd = d; best = i; }
    }
    free[best] = 0; pos[best * 3] = t[0]; pos[best * 3 + 1] = t[1]; pos[best * 3 + 2] = t[2];
    kind[best] = t[3]; el[best] = t[4]; u[best] = t[5];
  }
  const net = { V, E, adj, pos, kind, el, u };
  ruleCache.set(CN, net);
  return net;
}

// Target positions for every core shape, built once per point count.
const shapeCache = new Map();
function coreShapes(CN) {
  if (shapeCache.has(CN)) return shapeCache.get(CN);
  const RULE = ruleNetwork(CN);
  const SHAPES = [
    (i) => fib(i, CN),
    // IT Checks: stacked tables
    (i) => {
      const per = Math.ceil(CN / 6), slab = Math.floor(i / per), j = i % per, side = Math.ceil(Math.sqrt(per));
      return [((j % side) / (side - 1) - 0.5) * 1.5, -0.85 + slab * 0.34, (Math.floor(j / side) / (side - 1) - 0.5) * 1.5];
    },
    // Data Validation: a source wall, a target wall, records crossing between
    (i) => {
      if (i % 5 === 0) return [rnd(-0.75, 0.75), Math.round(rnd(-1, 1) * 12) / 12, Math.round(rnd(-0.9, 0.9) * 8) / 8];
      const side = i % 2 ? 1 : -1, j = Math.floor(i / 2);
      return [side * 0.85, ((j % 28) / 27) * 2 - 1, (Math.floor(j / 28) % 20) / 19 * 1.8 - 0.9];
    },
    // Business rules: the rule network
    (i) => [RULE.pos[i * 3], RULE.pos[i * 3 + 1], RULE.pos[i * 3 + 2]],
    // IND/CTA: a torus
    (i) => { const a = (i / CN) * Math.PI * 2, v = i * 2.399963 * 7, R0 = 0.8, r = 0.27; return [(R0 + r * Math.cos(v)) * Math.cos(a), r * Math.sin(v) * 1.1, (R0 + r * Math.cos(v)) * Math.sin(a)]; },
    // Safety: a curved shield with a check through it
    (i) => {
      if (i % 9 === 0) {
        const t = Math.random();
        const q = t < 0.35 ? [-0.42 + t / 0.35 * 0.32, 0.02 - t / 0.35 * 0.3] : [-0.1 + (t - 0.35) / 0.65 * 0.6, -0.28 + (t - 0.35) / 0.65 * 0.68];
        return [-0.4 + rnd(-0.03, 0.03), q[1], -q[0]];
      }
      for (;;) {
        const x = rnd(-1, 1), y = rnd(-1.25, 1);
        const half = y > 0 ? 1 - y * y * 0.12 : Math.cos(Math.min(1, -y / 1.25) * Math.PI / 2);
        if (Math.abs(x) <= half * 0.9) return [-(0.3 - x * x * 0.35 - y * y * 0.1), y, -x * 0.9];
      }
    },
  ];
  const out = SHAPES.map((fn) => {
    const a = new Float32Array(CN * 3);
    for (let i = 0; i < CN; i++) { const v = fn(i); a[i * 3] = v[0] * CORE_R; a[i * 3 + 1] = v[1] * CORE_R; a[i * 3 + 2] = v[2] * CORE_R; }
    return a;
  });
  shapeCache.set(CN, out);
  return out;
}

/* Rows that ride the stream: id, then country and date as they arrived, flipping to ISO after the gate. */
const pick = (a) => a[(Math.random() * a.length) | 0];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const COUNTRY = { US: ['us', 'USA', 'United States'], CA: ['ca', 'Canada', 'CA'], DE: ['de', 'Germany', 'DEU'], FR: ['fr', 'France'], JP: ['jp', 'Japan', 'JPN'], GB: ['uk', 'U.K.', 'gb'], ES: ['es', 'Spain'], IN: ['in', 'India'], BR: ['br', 'Brasil'] };
function makeRow() {
  const id = `${pick(['IND', 'CTA', 'AE', 'SUB'])}-${100000 + ((Math.random() * 899999) | 0)}`;
  const cc = pick(Object.keys(COUNTRY));
  const y = 2023 + ((Math.random() * 3) | 0), m = (Math.random() * 12) | 0, d = 1 + ((Math.random() * 28) | 0);
  const iso = `${y}-${pad(m + 1)}-${pad(d)}`;
  const rawDate = pick([`${pad(m + 1)}/${pad(d)}/${String(y).slice(2)}`, `${pad(d)}-${MON[m]}-${y}`, `${y}${pad(m + 1)}${pad(d)}`, `${d}.${m + 1}.${y}`]);
  return { id, rawC: pick(COUNTRY[cc]), cc, rawDate, iso };
}

/**
 * Starts the scene. Returns null when the browser can't give us a 2D canvas.
 * suites: [{ id, name }] in the order shown. still: one settled frame, no loop.
 * calm: skip the boot (a return visit), start fully formed.
 */
export function createScene({ root, hero, canvas, rows, copy, suites, still: startStill = false, lite: startLite = false, calm = false }) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  let W = 0, H = 0, L = 0, GX = 0, GY = 0, S = 1, dim = false, small = false, heroR = 0, contentR = 0, topLimit = 24, bottomLimit = 0;
  let DPR = 1, devW = 0, devH = 0, Z = 1;
  let lite = startLite;
  let still = startStill;
  const snap = (v) => Math.round(v * DPR) / DPR;
  const hair = () => Math.max(1, Math.round(DPR)) / DPR;

  // The canvas starts at L, not 0: left of that it would only draw under the copy's veil
  function fitCanvas() {
    const native = window.devicePixelRatio || 1, CW = W - L;
    // trust the exact device size only when it agrees with devicePixelRatio
    const exact = devW && Math.abs(devW - CW * native) < 2 && Math.abs(devH - H * native) < 2;
    let bw = exact ? devW : Math.round(CW * native), bh = exact ? devH : Math.round(H * native);
    // ponytail: one cap at ~16.6M backing pixels (an 8K canvas); past it the scene renders smaller
    const k = Math.sqrt(16_600_000 / Math.max(1, bw * bh));
    if (k < 1) { bw = Math.round(bw * k); bh = Math.round(bh * k); }
    bw = Math.max(1, bw); bh = Math.max(1, bh);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    DPR = bw / Math.max(1, CW);
    // drawing stays in hero coordinates
    ctx.setTransform(DPR, 0, 0, bh / Math.max(1, H), -L * DPR, 0);
  }

  // The gate sits in the open paper right of the copy. Too little room: it glows quietly behind the copy.
  function place() {
    // big screens at 100% scaling: the copy and the suites scale up in quarter steps, so a
    // 1440p or 4K monitor looks like 1080p rather than a postage stamp. Set first: it moves the copy
    const z = Math.max(1, Math.floor(Math.min(root.clientWidth / 1844, root.clientHeight / 1020) * 4) / 4);
    if (z !== Z) { Z = z; root.style.setProperty('--z', String(z)); }
    // (a stale device-pixel size from before a resize fails fitCanvas's check and is ignored)
    W = hero.clientWidth; H = hero.clientHeight;
    small = root.clientWidth < 900 || root.clientHeight < 560;
    const hr = hero.getBoundingClientRect();
    // measure the text itself, not its block boxes, which stretch the full width
    heroR = small ? 0 : Math.max(0, ...[...copy.querySelectorAll('[data-measure]')].map((el) => {
      const rg = document.createRange(); rg.selectNodeContents(el);
      return rg.getBoundingClientRect().right - hr.left;
    }));
    contentR = W - 24;
    dim = small || W - heroR < 320;
    if (dim) {
      GX = W * 0.74; GY = H * 0.42;
      S = Math.min(W * 0.085, H * 0.09);
    } else {
      const free = W - heroR;
      GX = heroR + free * 0.5; GY = H * 0.52;
      // the whole dial, outer ring included, stays clear of the copy and the suites bar
      S = Math.min(H * 0.12, free * 0.13, W * 0.065);
    }
    canvas.style.opacity = dim ? '0.4' : '1';
    // a multiple of 4 css px lands on whole device pixels at 125%, 150% and 175% too
    L = dim ? 0 : Math.floor(heroR * 0.5 / 4) * 4;
    canvas.style.left = L + 'px';
    canvas.style.width = W - L + 'px';
    topLimit = 24; bottomLimit = H - 16;
    root.style.setProperty('--gx', (GX / Math.max(1, W) * 100).toFixed(2) + '%');
    root.style.setProperty('--gy', (GY / Math.max(1, H) * 100).toFixed(2) + '%');
    // where the core glow and the floor shadow sit with the camera at rest, for the CSS that
    // paints them once when there's no GPU to paint them every frame
    const cp0 = Math.cos(-0.2), sp0 = Math.sin(-0.2), kf = 10 / (10 + FLOOR_Y * sp0);
    root.style.setProperty('--gr', Math.round(RG * 1.5 * S) + 'px');
    root.style.setProperty('--fy', Math.round(GY - FLOOR_Y * cp0 * kf * S) + 'px');
    root.style.setProperty('--fr', Math.round(RG * 2.2 * S * kf) + 'px');
    // hover offsets rounded to whole device pixels, so lifted text comes to rest sharp
    const u = Z * (window.devicePixelRatio || 1);
    root.style.setProperty('--lift', (Math.round(2 * u) / u).toFixed(4) + 'px');
    root.style.setProperty('--nudge', (Math.round(4 * u) / u).toFixed(4) + 'px');
    fitCanvas();
  }

  /* camera */
  let yaw = 0.62, pitch = -0.2, D = 10, cyw = 1, syw = 0, cp = 1, sp = 0;
  let mx = 0.5, my = 0.5, lx = -1e4, ly = -1e4;
  let lensX = 0, lensY = 0, lensA = 0;
  function proj(x, y, z, o) {
    const x1 = x * cyw + z * syw;
    const z1 = -x * syw + z * cyw;
    const y1 = y * cp - z1 * sp;
    const z2 = y * sp + z1 * cp;
    const d = z2 + D;
    o.ok = d > 0.35;
    const k = 10 / (d > 0.35 ? d : 0.35);
    o.x = GX + x1 * k * S; o.y = GY - y1 * k * S; o.z = z2; o.k = k;
    return o;
  }

  /* the core */
  const CN = hero.clientWidth < 900 ? 800 : 1900;
  const RULE = ruleNetwork(CN);
  const ctgt = coreShapes(CN);
  const settled = still || calm;
  const cvel = new Float32Array(CN * 3), cdelay = new Float32Array(CN);
  const cpos = new Float32Array(CN * 3), cspd = new Float32Array(CN), cflag = new Float32Array(CN).fill(-99);
  for (let i = 0; i < CN; i++) {
    if (settled) cpos.set(ctgt[0].subarray(i * 3, i * 3 + 3), i * 3);
    else {
      // scattered far out; the boot pulls everything in
      const a = rnd(0, Math.PI * 2), b = Math.acos(rnd(-1, 1)), d = rnd(9, 18);
      cpos[i * 3] = Math.sin(b) * Math.cos(a) * d; cpos[i * 3 + 1] = Math.cos(b) * d; cpos[i * 3 + 2] = Math.sin(b) * Math.sin(a) * d;
    }
    cspd[i] = rnd(3.2, 5.2);
    cdelay[i] = (ctgt[0][i * 3] / CORE_R + 1) * 0.12 + Math.random() * 0.06;
  }
  const liteSkip = Uint8Array.from({ length: CN }, () => (Math.random() < 0.5 ? 1 : 0));
  const cb = [0, 1, 2].map(() => CORE_ALPHA.map(() => ({ n: 0, d: new Float32Array(CN * 3) })));
  let morphT = 0, lastShape = 0, spinAng = 0, hoverSuite = -1, busy = false;

  /* rule-network signals */
  let ruleMix = 0, ruleNext = 0, ruleBeat = -9;
  const ruleFire = new Float32Array(12).fill(-9), ruleRed = new Uint8Array(12);
  const spokeHead = new Float32Array(12).fill(-9), arcHead = new Float32Array(30).fill(-9), arcDir = new Int8Array(30);
  const pulses = [];
  function stepRules(dt) {
    if (ruleMix > 0.9 && (ruleNext -= dt) <= 0) {
      ruleNext = rnd(0.25, 0.55);
      pulses.push({ arc: false, id: (Math.random() * 12) | 0, t: 0, dur: 0.45, hops: 2 });
      ruleBeat = time;
    }
    spokeHead.fill(-9); arcHead.fill(-9);
    for (let k = pulses.length - 1; k >= 0; k--) {
      const p = pulses[k];
      p.t += dt / p.dur;
      if (p.t >= 1 && !p.hit) {
        // the node fires; 1 in 6 catches a violation; the signal usually hops on
        p.hit = true;
        const n = p.arc ? p.to : p.id;
        ruleFire[n] = time; ruleRed[n] = Math.random() < 0.16 ? 1 : 0;
        if (p.hops > 0 && Math.random() < 0.8) {
          const opts = RULE.adj[n].filter((e) => !p.arc || e !== p.id);
          const e = opts[(Math.random() * opts.length) | 0], [a, b] = RULE.E[e];
          pulses.push({ arc: true, id: e, dir: a === n ? 1 : -1, to: a === n ? b : a, t: 0, dur: 0.6, hops: p.hops - 1 });
        }
      }
      if (p.t > 1.22) { pulses.splice(k, 1); continue; }
      if (p.arc) { arcHead[p.id] = p.t; arcDir[p.id] = p.dir; } else spokeHead[p.id] = p.t;
    }
  }

  /* records: fewer on small screens and on machines without a GPU, where the canvas is drawn by the CPU */
  const N = CN === 800 ? 600 : startLite ? 400 : 950;
  const LABELS = CN === 800 ? 0 : startLite ? 16 : 40;
  const LANES = [];
  for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) LANES.push([(r - 1.5) * 0.52, (c - 1) * 0.62]);
  const recs = [];
  function reset(p, anywhere) {
    p.x = anywhere ? rnd(X0, X1) : X0 - rnd(0, 3);
    p.th = rnd(0, Math.PI * 2);
    p.rho = Math.sqrt(Math.random());
    p.v = rnd(1.7, 2.7);
    p.ph = rnd(0, Math.PI * 2);
    p.dirty = Math.random() < 0.2;
    p.cells = p.cells || new Uint8Array(4);
    p.cells[0] = 0;
    for (let c = 1; c < 4; c++) p.cells[c] = Math.random() < 0.35 ? 1 : 0;
    if (p.dirty) { const c = 1 + ((Math.random() * 3) | 0); p.cells[c] = Math.random() < 0.7 ? 2 : 3; if (Math.random() < 0.3) p.cells[1 + (c % 3)] = 2; }
    p.badCell = 1 + ((Math.random() * 3) | 0);
    p.cross = -9;
    p.flag = Math.random() < 0.022;
    p.lane = LANES[(Math.random() * LANES.length) | 0];
    p.state = 0; // 0 inbound, 1 passed, 2 held at the gate
    p.age = 0;
    p.row = p.lab ? makeRow() : null;
    p.ca = 0;
    if (anywhere && p.x > 0) {
      if (p.flag) p.x = -rnd(0, 6);
      else { p.state = 1; p.y0 = p.lane[0]; p.z0 = p.lane[1]; }
    }
    return p;
  }
  for (let i = 0; i < N; i++) recs.push(reset({ lab: i < LABELS }, true));
  function inbound(p, x, t, o) {
    const f = x < 0 ? x / X0 : 0;
    const rad = RG * 0.82 * p.rho * (1 + f * 2.6);
    const a = p.th + Math.sin(t * 0.5 + p.ph + x * 0.33) * 0.7 * f;
    o.x = x;
    o.y = rad * Math.cos(a) + Math.sin(x * 0.8 + p.ph) * 0.7 * f;
    o.z = rad * Math.sin(a);
  }
  function outbound(p, x, o) {
    const e = smooth01(x / 2.4);
    o.x = x;
    o.y = p.y0 + (p.lane[0] - p.y0) * e;
    o.z = p.z0 + (p.lane[1] - p.z0) * e;
  }
  // a caught record sends one shockwave; two at most at a time, so they read as events, not noise
  const bursts = [];
  let lastBurst = -9;
  function caught() {
    for (let k = 0; k < 3; k++) cflag[(Math.random() * CN) | 0] = time;
    if (still || bursts.length >= 2 || time - lastBurst < 0.45) return;
    bursts.push({ t: 0 });
    lastBurst = time;
  }

  // streaks and chips are bucketed by colour and brightness: ~45 style switches a frame, not thousands
  const SB = {};
  for (const k of KINDS) SB[k] = Array.from({ length: BUCKETS }, () => ({ n: 0, d: new Float32Array(N * 4) }));
  const CB = Array.from({ length: CHIP_COLS }, () => Array.from({ length: 4 }, () => ({ n: 0, d: new Float32Array(N * 5 * 4) })));
  const labels = [];
  function pushCell(col, ai, x, y, w, h) {
    const b = CB[col][ai], q = b.n * 4;
    b.d[q] = x; b.d[q + 1] = y; b.d[q + 2] = w; b.d[q + 3] = h; b.n++;
  }
  function pushChip(p, x, y, k, a) {
    // chips fade out before they reach the copy
    a *= smooth01((x - heroR * 0.85) / 220) ** 0.5;
    if (a < 0.04) return;
    const w = Math.max(8, Math.min(28, 0.3 * S * k)), h = Math.max(3, Math.min(6.5, w * 0.22));
    const cw = (w - 3) / 4, x0 = x - w, y0 = y - h / 2;
    const ai = Math.min(3, (a * 4) | 0);
    if (p.state === 2) {
      for (let c = 0; c < 4; c++) pushCell(c === p.badCell ? 6 : 5, 3, x0 + c * (cw + 1), y0, cw, h);
      return;
    }
    // after the gate the fields turn clean one by one, left to right
    const done = p.state === 1 ? (time - p.cross) / VALIDATE_T * 4 : -1;
    for (let c = 0; c < 4; c++) {
      const col = c < done ? 4 : p.cells[c];
      pushCell(col, col === 4 ? Math.max(ai, 2) : ai, x0 + c * (cw + 1), y0, cw, h);
    }
    if (done >= 4) pushCell(4, 3, x + 2, y - 1, 2, 2);
  }

  /* row cards */
  const measure = document.createElement('canvas').getContext('2d');
  function cardW(row) {
    if (!row.w0) {
      if (!measure) return (row.w0 = 260);
      measure.font = '700 12px ' + MONO;
      const id = measure.measureText(row.id).width;
      measure.font = '600 12px ' + MONO;
      const tw = (a, b) => Math.max(measure.measureText(a).width, measure.measureText(b).width);
      // id padding 18, two value cells 16 + 1 border each, status cell 26 + 1 border, card border 2
      row.w0 = id + tw(row.rawC, row.cc) + tw(row.rawDate, row.iso) + 18 + 34 + 27 + 2;
    }
    return row.w0;
  }
  const cardBoxes = [], cardOrder = [], cardPool = [];
  let frameId = 0;
  function syncCard(p, x, y, al, done, k) {
    let c = p.card;
    if (!c || c.owner !== p) {
      c = cardPool.find((q) => !q.owner);
      if (!c) {
        const el = document.createElement('div');
        el.className = 'dqw-rc';
        rows.appendChild(el);
        c = { el, owner: null };
        cardPool.push(c);
      }
      const f = p.row;
      c.vals = [[f.rawC, f.cc], [f.rawDate, f.iso]];
      // each value cell is as wide as the longer of its two texts, so a flip never resizes the card
      c.el.innerHTML = `<b>${esc(f.id)}</b>` + c.vals.map(([a, b]) => `<span class="dqw-f${a !== b ? ' d' : ''}" style="min-width:calc(${Math.max(a.length, b.length)} * (1ch + .01em) + 17px)">${esc(a)}</span>`).join('') + '<i class="dqw-st raw"></i>';
      c.cells = c.el.querySelectorAll('.dqw-f');
      c.st = c.el.querySelector('.dqw-st');
      c.flips = 0; c.stage = 'raw'; c.clean = false; c.tf = ''; c.op = '';
      c.el.classList.remove('clean');
      c.owner = p; p.card = c;
    }
    c.used = frameId;
    const flips = Math.max(0, Math.min(2, Math.ceil(done - 1)));
    while (c.flips < flips) {
      const cell = c.cells[c.flips];
      cell.textContent = c.vals[c.flips][1];
      cell.className = 'dqw-f ok';
      c.flips++;
    }
    const stage = p.state === 0 ? 'raw' : done >= 3 ? 'ok' : 'run';
    if (stage !== c.stage) { c.stage = stage; c.st.className = 'dqw-st ' + stage; }
    if (!c.clean && p.state === 1) { c.clean = true; c.el.classList.add('clean'); }
    // scale after the move, so the row shrinks toward the particle it sits on
    const tf = `translate3d(${snap(x)}px,${snap(y - CARD_H / 2)}px,0)` + (k > 0.995 ? '' : ` scale(${k.toFixed(3)})`);
    if (tf !== c.tf) { c.tf = tf; c.el.style.transform = tf; }
    const op = al > 0.97 ? '1' : al.toFixed(2);
    if (op !== c.op) { c.op = op; c.el.style.opacity = op; }
  }

  const tmp = {}, tmp2 = {}, tmp3 = {};

  // The floor grid without a GPU: fewer lines, cut into short pieces and stroked flat in four
  // bands of brightness by their distance from the gate. Looks like the gradient fade; a
  // gradient stroke costs the CPU about as much as the rest of the grid put together
  const gridBands = [0.14, 0.1, 0.06, 0.025];
  function liteGrid(fx, fy, ig, dt) {
    const R = Math.max(1, S * 14);
    const paths = gridBands.map(() => new Path2D());
    const line = (ax, az, bx, bz) => {
      for (let k = 0; k < 10; k++) {
        const u0 = k / 10, u1 = (k + 1) / 10;
        proj(ax + (bx - ax) * u0, FLOOR_Y, az + (bz - az) * u0, tmp);
        proj(ax + (bx - ax) * u1, FLOOR_Y, az + (bz - az) * u1, tmp2);
        if (!tmp.ok || !tmp2.ok) continue;
        const dx = (tmp.x + tmp2.x) / 2 - fx, dy = (tmp.y + tmp2.y) / 2 - fy;
        const d = Math.sqrt(dx * dx + dy * dy) / R;
        if (d >= 1) continue;
        const p = paths[(d * gridBands.length) | 0];
        p.moveTo(tmp.x, tmp.y); p.lineTo(tmp2.x, tmp2.y);
      }
    };
    for (let z = -7.2; z <= 7.21; z += 1.8) line(-14, z, 12, z);
    gridOff = (gridOff + dt * (1.1 + warp * 8)) % 2;
    for (let x = -15 + gridOff; x <= 13; x += 2) line(x, -7.2, x, 7.2);
    ctx.lineWidth = 1;
    paths.forEach((p, i) => { ctx.strokeStyle = rgb(INK, gridBands[i] * ig); ctx.stroke(p); });
  }
  function ringPath(r, a0, a1, xo, n, into) {
    const path = into || new Path2D();
    let started = false;
    for (let i = 0; i <= n; i++) {
      const a = a0 + (a1 - a0) * (i / n);
      proj(xo, r * Math.cos(a), r * Math.sin(a), tmp);
      if (!tmp.ok) { started = false; continue; }
      if (started) path.lineTo(tmp.x, tmp.y); else { path.moveTo(tmp.x, tmp.y); started = true; }
    }
    return path;
  }

  // Slow machine: draw half the core points (resolution never drops). Reacts to a
  // sustained slowdown measured against the frame rate we aim for, not to hiccups.
  // Without a GPU we already aim low (30fps); if even that can't hold, a calm still
  // frame beats a stutter
  let vsync = 16.7, avgMs = 16.7, slowFor = 0, fastFor = 0, liteGap = 28, late = 0;
  function watchdog(ms) {
    if (startLite) {
      // an even pace reads smoother than a quicker, uneven one: when more than about one frame
      // in ten comes late, step down to an even 20fps; late at that too, settle on a still frame.
      // The first seconds don't count (fonts, entrances and the boot all land there)
      if (time < 2.5) return;
      late += ((ms > liteGap * 1.5 ? 1 : 0) - late) * 0.05;
      if (late > 0.12) { late = 0; if (liteGap < 40) liteGap = 45; else { still = true; boot = 1; } }
      return;
    }
    vsync += (Math.min(ms, 50) - vsync) * (ms < vsync ? 0.1 : 0.004);
    avgMs += (Math.min(ms, 50) - avgMs) * 0.05;
    if (avgMs > vsync * 1.5) { slowFor += ms; fastFor = 0; }
    else { slowFor = 0; fastFor = avgMs < vsync * 1.15 ? fastFor + ms : 0; }
    if (!lite && slowFor > 1500) { lite = true; slowFor = 0; }
    else if (lite && fastFor > 4000) { lite = false; fastFor = 0; }
  }

  let warp = 0, warpT = 0;
  let boot = settled ? 1 : 0;
  let last = performance.now(), time = 0, gridOff = 0;
  let capCur = -1, capPrev = -1, capT = 1;
  let raf = 0, dead = false;
  const holds = new Set();

  function frame(now) {
    raf = 0;
    if (dead) return;
    // no GPU: 30fps, drawing on every other vsync (by its timestamp, so the pace stays even; 20fps if need be).
    // The frames in between do nothing, and with nothing else animating they cost next to nothing
    if (startLite && !still && now - last < liteGap) { schedule(); return; }
    const raw = now - last;
    last = now;
    const dt = still ? 0.016 : Math.min(0.05, Math.max(0, raw / 1000));
    if (!still && raw < 200) watchdog(raw);
    time += dt;
    if (!still) boot = Math.min(1, boot + dt * 0.55);
    const ig = 1 - Math.pow(1 - boot, 3); // ignition, 0 to 1
    const live = 1 - warp;

    // the camera drifts with the pointer and dives into the gate on launch
    warp += (warpT - warp) * (1 - Math.exp(-dt * (warpT ? 2.2 : 4)));
    const kCam = 1 - Math.exp(-dt * 2.5);
    yaw += (0.62 + (mx - 0.5) * 0.3 - warp * 0.5 - yaw) * kCam;
    pitch += (-0.2 + (my - 0.5) * 0.14 + warp * 0.18 - pitch) * kCam;
    D = 10 - warp * 9.2 + (1 - ig) * 6;
    cyw = Math.cos(yaw); syw = Math.sin(yaw); cp = Math.cos(pitch); sp = Math.sin(pitch);
    const ys = RG * 0.96 * Math.sin(time * 1.15); // scanner chord height

    ctx.clearRect(L, 0, W - L, H);

    // floor grid, scrolling with the data, fading out from the gate
    proj(0, FLOOR_Y, 0, tmp3);
    const floorX = tmp3.x, floorY = tmp3.y, floorOk = tmp3.ok, floorK = tmp3.k;
    if (startLite) liteGrid(floorX, floorY, ig, dt);
    else {
      const g = ctx.createRadialGradient(floorX, floorY, 0, floorX, floorY, Math.max(1, S * 14));
      g.addColorStop(0, rgb(INK, 0.16 * ig)); g.addColorStop(1, rgb(INK, 0));
      ctx.strokeStyle = g;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let z = -7.2; z <= 7.21; z += 1.2) {
        proj(-14, FLOOR_Y, z, tmp); proj(12, FLOOR_Y, z, tmp2);
        if (tmp.ok && tmp2.ok) { ctx.moveTo(tmp.x, tmp.y); ctx.lineTo(tmp2.x, tmp2.y); }
      }
      gridOff = (gridOff + dt * (1.1 + warp * 8)) % 1.5;
      for (let x = -15 + gridOff; x <= 13; x += 1.5) {
        proj(x, FLOOR_Y, -7.2, tmp); proj(x, FLOOR_Y, 7.2, tmp2);
        if (tmp.ok && tmp2.ok) { ctx.moveTo(tmp.x, tmp.y); ctx.lineTo(tmp2.x, tmp2.y); }
      }
      ctx.stroke();
    }
    // the soft shadow under the gate and the glow in its core are big gradient fills: GPU only.
    // Without one, the page behind the canvas carries a still glow instead (see DQEWelcome.css)
    if (floorOk && !startLite) {
      const rr = Math.max(1, RG * 2.2 * S * floorK);
      ctx.save();
      ctx.translate(floorX, floorY); ctx.scale(1, 0.22);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rr);
      g.addColorStop(0, rgb(INK, 0.09 * ig)); g.addColorStop(1, rgb(INK, 0));
      ctx.fillStyle = g;
      ctx.fillRect(-rr, -rr, rr * 2, rr * 2);
      ctx.restore();
    }

    // core glow
    proj(0, 0, 0, tmp);
    if (!startLite) {
      const pulse = 0.85 + Math.sin(time * 2.1) * 0.15 + warp * 1.5;
      const rr = Math.max(1, RG * 1.5 * S * tmp.k);
      const g = ctx.createRadialGradient(tmp.x, tmp.y, 0, tmp.x, tmp.y, rr);
      g.addColorStop(0, rgb(FLAG, Math.min(1, 0.12 * ig * pulse)));
      g.addColorStop(0.35, rgb(FLAG, 0.04 * ig));
      g.addColorStop(1, rgb(FLAG, 0));
      ctx.fillStyle = g;
      ctx.fillRect(tmp.x - rr, tmp.y - rr, rr * 2, rr * 2);
    }

    /* core */
    {
      const shapeNow = hoverSuite >= 0 ? SHAPE_OF[suites[hoverSuite]?.id] || 0 : 0;
      if (shapeNow !== lastShape) { lastShape = shapeNow; morphT = 0; }
      morphT += dt;
      const tgt = ctgt[shapeNow];
      // the shield turns to face the camera and sways; everything else keeps spinning
      if (shapeNow === SHIELD) {
        const want = yaw + Math.PI / 2 + Math.sin(time * 0.8) * 0.25;
        const d = ((want - spinAng) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI;
        spinAng += still ? d : d * (1 - Math.exp(-dt * 3));
      } else spinAng += dt * 0.28;
      const cs = Math.cos(spinAng), ss = Math.sin(spinAng);
      const blow = 1 + warp * warp * 5;
      const lens = 100;
      // the pointer parts the cloud like a hand through water
      const ptr = lx > -1e3 && !busy;
      if (ptr) {
        if (lensA < 0.01) { lensX = lx; lensY = ly; }
        const kL = 1 - Math.exp(-dt * 14);
        lensX += (lx - lensX) * kL; lensY += (ly - lensY) * kL;
      }
      lensA += ((ptr ? 1 : 0) - lensA) * (1 - Math.exp(-dt * 6));
      for (const g of cb) for (const a of g) a.n = 0;
      const liteK = lite ? 1.2 : 1;
      const ruleOn = shapeNow === RULES ? 1 : 0;
      ruleMix = still ? ruleOn : ruleMix + (ruleOn - ruleMix) * (1 - Math.exp(-dt * 3));
      if (!still && (ruleMix > 0.01 || pulses.length)) stepRules(dt);
      const beat = Math.max(0, 1 - (time - ruleBeat) / 0.4) ** 2;
      for (let i = 0; i < CN; i++) {
        const o = i * 3;
        // a ripple sweeps along the gate axis; each point eases in on a critically damped spring
        if (morphT - cdelay[i] > 0) {
          const w = cspd[i], w2 = w * w, c2 = 2 * w;
          for (let a = 0; a < 3; a++) {
            const j = o + a;
            cvel[j] += (w2 * (tgt[j] - cpos[j]) - c2 * cvel[j]) * dt;
            cpos[j] += cvel[j] * dt;
          }
        }
        // lite skips a random half (every other index would leave stripes on the spiral)
        if (lite && liteSkip[i]) continue;
        let x0 = cpos[o], y = cpos[o + 1], z0 = cpos[o + 2];
        let rc = 0, wsz = 1;
        if (ruleMix > 0.002) {
          const kd = RULE.kind[i], m = ruleMix;
          wsz = 1 + (RULE_W[kd] - 1) * m;
          if (kd === 1) {
            const s = 1 + m * (0.05 * Math.sin(time * 2.4) + 0.14 * beat);
            x0 *= s; y *= s; z0 *= s;
            if (m > 0.5 && x0 * x0 + y * y + z0 * z0 < 0.16) rc = 2;
          } else if (kd === 2) {
            const n = RULE.el[i], f = time - ruleFire[n];
            if (f < 0.6) {
              const e = 1 - f / 0.6, s = 1 + 0.7 * e * e * m, c = RULE.V[n];
              x0 = c[0] * CORE_R + (x0 - c[0] * CORE_R) * s;
              y = c[1] * CORE_R + (y - c[1] * CORE_R) * s;
              z0 = c[2] * CORE_R + (z0 - c[2] * CORE_R) * s;
              if (m > 0.5) { rc = ruleRed[n] ? 2 : 1; wsz *= 0.7; }
            }
          } else if (kd >= 3 && m > 0.5) {
            const e = RULE.el[i], h = kd === 3 ? spokeHead[e] : arcHead[e];
            const u = kd === 4 && arcDir[e] < 0 ? 1 - RULE.u[i] : RULE.u[i];
            if (u <= h && u > h - 0.2) { rc = 1; wsz *= 0.5 + 2.5 * (0.2 - (h - u)); }
          }
        }
        const x = (x0 * cs - z0 * ss) * blow, z = (x0 * ss + z0 * cs) * blow;
        proj(x, y * blow, z, tmp);
        if (!tmp.ok) continue;
        let X = tmp.x, Y = tmp.y;
        if (lensA > 0.005) {
          const dx = X - lensX, dy = Y - lensY, d2 = dx * dx + dy * dy;
          if (d2 < lens * lens) { const d = Math.sqrt(d2) || 1, f = 1 - d / lens, push = f * f * (3 - 2 * f) * 22 * lensA; X += dx / d * push; Y += dy / d * push; }
        }
        const depth = Math.max(0, Math.min(1, 0.5 - tmp.z / (CORE_R * 2.4)));
        const flagged = time - cflag[i] < 2.6;
        const col = flagged ? 2 : rc || (Math.abs(y - ys) < 0.09 ? 1 : 0);
        const bk = cb[col][Math.min(3, Math.max(col ? 2 : 0, (depth * 4) | 0))];
        const size = (col ? 1.7 : 1) * wsz * (0.7 + depth * 1.3) * tmp.k * (S / 60) * liteK;
        bk.d[bk.n * 3] = X; bk.d[bk.n * 3 + 1] = Y; bk.d[bk.n * 3 + 2] = size; bk.n++;
      }
      for (let c = 0; c < 3; c++) for (let a = 0; a < CORE_ALPHA.length; a++) {
        const bk = cb[c][a]; if (!bk.n) continue;
        ctx.fillStyle = rgb(CORE_COLS[c], Math.min(1, CORE_ALPHA[a] * ig * 1.15));
        for (let n = 0; n < bk.n; n++) { const s = bk.d[n * 3 + 2]; ctx.fillRect(bk.d[n * 3] - s / 2, bk.d[n * 3 + 1] - s / 2, s, s); }
      }
    }

    /* records */
    for (const k of KINDS) for (const b of SB[k]) b.n = 0;
    labels.length = 0;
    for (const g of CB) for (const b of g) b.n = 0;
    const speed = 1 + warp * 7;
    for (const p of recs) {
      const step = p.v * dt * speed;
      if (p.state === 0) {
        p.x += step;
        if (p.x >= 0) {
          inbound(p, 0, time, tmp3);
          p.y0 = tmp3.y; p.z0 = tmp3.z;
          // the warp fly-through is a show, not throughput
          if (p.flag && warp < 0.2) { p.state = 2; p.age = 0; p.oa = Math.atan2(p.z0, p.y0); caught(); }
          else { p.state = 1; p.x = 0; p.cross = time; }
        }
      } else if (p.state === 1) {
        p.x += step * 1.3;
        if (p.x > X1) { reset(p, false); continue; }
      } else {
        p.age += dt;
        if (p.age > 3.4 || warp > 0.3) { reset(p, false); continue; }
      }

      let kind, a;
      if (p.state === 0) {
        inbound(p, p.x, time, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp);
        inbound(p, p.x - 0.32 * speed, time, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp2);
        kind = p.dirty ? 'dirty' : 'raw';
        a = Math.max(0, Math.min(1, (p.x - X0) / 4)) * (0.35 + (1 - p.x / X0) * 0.65);
      } else if (p.state === 1) {
        outbound(p, p.x, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp);
        outbound(p, p.x - 0.55 * speed, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp2);
        kind = 'clean';
        a = Math.min(1, (X1 - p.x) / 5);
      } else {
        // held records orbit the gate rim, then fade away
        const ang = p.oa + p.age * 1.6, r = RG * (1.02 + p.age * 0.02);
        const wob = Math.sin(p.age * 6) * 0.05;
        proj(wob, r * Math.cos(ang), r * Math.sin(ang), tmp);
        proj(wob, r * Math.cos(ang - 0.3), r * Math.sin(ang - 0.3), tmp2);
        kind = 'flag';
        a = Math.min(1, (3.4 - p.age) / 0.8);
      }
      if (!tmp.ok || !tmp2.ok) continue;
      a *= ig;
      if (a <= 0.02) continue;
      const b = SB[kind][Math.min(BUCKETS - 1, (a * BUCKETS) | 0)], q = b.n * 4;
      b.d[q] = tmp2.x; b.d[q + 1] = tmp2.y; b.d[q + 2] = tmp.x; b.d[q + 3] = tmp.y; b.n++;
      if (p.row && !dim && warp < 0.05 && p.state !== 2) labels.push(p, tmp.x, tmp.y, a, tmp.k);
      if (live > 0.25) pushChip(p, tmp.x, tmp.y, tmp.k, a * live);
    }
    ctx.lineCap = 'round';
    const drawSet = (set, col, w, boost) => {
      for (let i = 0; i < BUCKETS; i++) {
        const b = set[i]; if (!b.n) continue;
        ctx.beginPath();
        for (let n = 0; n < b.n; n++) { const q = n * 4; ctx.moveTo(b.d[q], b.d[q + 1]); ctx.lineTo(b.d[q + 2], b.d[q + 3]); }
        ctx.strokeStyle = rgb(col, Math.min(1, (i + 1) / BUCKETS * 0.85 * boost)); ctx.lineWidth = w; ctx.stroke();
      }
    };
    // trails step back while the chips carry the story, and come back for the warp
    const tr = 0.3 + 0.7 * warp;
    drawSet(SB.raw, RAW, 1, 0.75 * tr);
    drawSet(SB.dirty, DIRTY, 1, 0.8 * tr);
    drawSet(SB.clean, RAW, 1.2, 0.5 * tr);
    drawSet(SB.flag, FLAG, 2, 1.2 * tr);
    for (let c = 0; c < CHIP_COLS; c++) for (let a = 0; a < 4; a++) {
      const b = CB[c][a]; if (!b.n) continue;
      ctx.fillStyle = rgb(CHIP_RGB[c], Math.min(1, CHIP_AL[a] * CHIP_BOOST[c] * ig));
      for (let n = 0; n < b.n; n++) { const q = n * 4; ctx.fillRect(snap(b.d[q]), snap(b.d[q + 1]), Math.max(1 / DPR, snap(b.d[q + 2])), Math.max(1 / DPR, snap(b.d[q + 3]))); }
    }

    // caption over the gate: measured first, so the row cards keep out of its way
    if (hoverSuite !== capCur) { capPrev = capCur; capCur = hoverSuite; capT = still ? 1 : 0; }
    capT = Math.min(1, capT + dt / 0.5);
    const capAl = ig * live;
    proj(0, RG * 1.45, 0, tmp3);
    const capOn = !dim && tmp3.ok && capAl > 0.02;
    frameId++;
    cardBoxes.length = 0;
    if (capOn) {
      ctx.font = '700 10px JohnsonText, Arial, sans-serif';
      if ('letterSpacing' in ctx) ctx.letterSpacing = '2.4px';
      const tw = ctx.measureText(captionText(capCur)).width;
      const cx = captionX(tw);
      cardBoxes.push(cx, captionY(0) - 11, tw + 14, 15);
    }

    // the data itself: readable rows, each value flipping from raw to clean once the row clears the gate
    const ringL = GX - S * RG * 0.45, ringR = GX + S * RG * 0.55;
    let cardsShown = 0;
    // rows already on screen keep their place; newcomers only take the space that is left
    cardOrder.length = 0;
    for (let n = 0; n < labels.length; n += 5) if (labels[n].ca > 0.5) cardOrder.push(n);
    for (let n = 0; n < labels.length; n += 5) if (!(labels[n].ca > 0.5)) cardOrder.push(n);
    for (const n of cardOrder) {
      const p = labels[n], X = labels[n + 1], Y = labels[n + 2];
      const w = cardW(p.row);
      const x = Math.round(X + 8), y = Math.round(Y);
      // rows grow out of their particle and shrink back into one
      const startX = p.state === 0 ? heroR + 24 : ringR - 30;
      const endX = p.state === 0 ? ringL : contentR - 16;
      const k = Math.min(smooth01((x - startX) / 170), smooth01((endX - x) / (w * 1.25)));
      const inZone = cardsShown < (startLite ? MAX_CARDS_LITE : MAX_CARDS) && k > 0.04 && y > topLimit + 20 && y < bottomLimit - 20;
      // never stack a row on another row or on the caption; a blocked row hides at once.
      // the newcomer is tested at full size, so it can't grow into a neighbour later
      let hit = false;
      for (let b = 0; b < cardBoxes.length; b += 4) {
        const bx = cardBoxes[b], by = cardBoxes[b + 1], bw = cardBoxes[b + 2], bh = cardBoxes[b + 3];
        if (x < bx + bw + 14 && x + w + 14 > bx && y - CARD_H / 2 - 8 < by + bh && y + CARD_H / 2 + 8 > by) { hit = true; break; }
      }
      if (hit) { p.ca = 0; continue; }
      p.ca += ((inZone ? 1 : 0) - p.ca) * (1 - Math.exp(-dt * 26));
      const al = p.ca * ig * live * Math.min(1, k * 2.5);
      if (al < 0.03) continue;
      cardBoxes.push(x, y - CARD_H * k / 2, w * k, CARD_H * k);
      cardsShown++;
      const done = p.state === 1 ? (time - p.cross - FLIP_DELAY) / FLIP_T * 3 : -1;
      syncCard(p, x, y, al, done, k);
    }
    for (const c of cardPool) {
      if (c.owner && c.used !== frameId) { c.owner.card = null; c.owner = null; c.el.style.opacity = '0'; c.op = '0'; }
    }

    /* the gate */
    const draw = Math.min(1, ig * 1.4); // the ring draws itself in during boot
    const A0 = -Math.PI / 2, A1 = A0 + Math.PI * 2 * draw;
    ctx.strokeStyle = rgb(FLAG, 0.9 * draw); ctx.lineWidth = 2.2; ctx.stroke(ringPath(RG, A0, A1, 0, 120));
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgb(FLAG, 0.28 * ig);
    ctx.stroke(ringPath(RG * 1.17, A0, A1, -0.15, 96));
    ctx.strokeStyle = rgb(BLUE, 0.3 * ig);
    ctx.stroke(ringPath(RG * 0.86, A0, A1, 0.12, 96));

    // spinning arc segments
    const arcsA = new Path2D(), arcsB = new Path2D();
    for (let i = 0; i < 3; i++) {
      const s0 = time * 0.6 + i * (Math.PI * 2 / 3);
      ringPath(RG * 1.09, s0, s0 + 0.55, 0, 24, arcsA);
      const s1 = -time * 0.9 + i * (Math.PI * 2 / 3) + 0.6;
      ringPath(RG * 0.93, s1, s1 + 0.32, 0, 16, arcsB);
    }
    ctx.strokeStyle = rgb(FLAG, 0.75 * ig); ctx.lineWidth = 2.4; ctx.stroke(arcsA);
    ctx.strokeStyle = rgb(BLUE, 0.6 * ig); ctx.lineWidth = 1.6; ctx.stroke(arcsB);

    // tick marks on the outer dial
    const ticks = new Path2D(), ticksBig = new Path2D();
    const rot = time * 0.05;
    const nt = startLite ? 48 : 96;
    for (let i = 0; i < nt; i++) {
      if (i / nt > draw) break;
      const a = rot + (i / nt) * Math.PI * 2;
      const long = i % (nt / 12) === 0;
      const r2 = RG * (1.25 + (long ? 0.1 : 0.045));
      proj(-0.15, RG * 1.25 * Math.cos(a), RG * 1.25 * Math.sin(a), tmp);
      proj(-0.15, r2 * Math.cos(a), r2 * Math.sin(a), tmp2);
      if (!tmp.ok || !tmp2.ok) continue;
      const t = long ? ticksBig : ticks;
      t.moveTo(tmp.x, tmp.y); t.lineTo(tmp2.x, tmp2.y);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgb(INK, 0.16 * ig); ctx.stroke(ticks);
    ctx.strokeStyle = rgb(INK, 0.42 * ig); ctx.stroke(ticksBig);

    // scanner: a chord sweeping up and down through the gate
    if (ig > 0.6) {
      const zs = Math.sqrt(Math.max(0, RG * RG - ys * ys));
      proj(0, ys, -zs, tmp); proj(0, ys, zs, tmp2);
      if (tmp.ok && tmp2.ok) {
        const al = Math.min(1, (ig - 0.6) * 2.5);
        const g = ctx.createLinearGradient(tmp.x, tmp.y, tmp2.x, tmp2.y);
        g.addColorStop(0, rgb(BLUE, 0)); g.addColorStop(0.5, rgb(BLUE, 0.7 * al)); g.addColorStop(1, rgb(BLUE, 0));
        ctx.strokeStyle = g;
        ctx.beginPath(); ctx.moveTo(tmp.x, tmp.y); ctx.lineTo(tmp2.x, tmp2.y);
        ctx.lineWidth = 1.5; ctx.stroke();
        ctx.globalAlpha = 0.12; ctx.lineWidth = 7; ctx.stroke(); ctx.globalAlpha = 1;
      }
    }

    // a caught record sends a shockwave along the gate plane
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i];
      b.t += dt;
      if (b.t > 1.2) { bursts.splice(i, 1); continue; }
      const u = b.t / 1.2, e = 1 - Math.pow(1 - u, 3);
      ctx.strokeStyle = rgb(FLAG, Math.pow(1 - u, 1.6) * 0.45);
      ctx.lineWidth = 2 - u;
      ctx.stroke(ringPath(RG * (1 + e * 0.9), 0, Math.PI * 2, 0, 96));
    }

    // the caption names the suite under the pointer: the old name drifts up and out, the new one rises in
    if (capOn) {
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      const e = 1 - Math.pow(1 - capT, 3);
      if (e < 1) caption(capPrev, capAl * (1 - e), -6 * e);
      caption(capCur, capAl * e, 6 * (1 - e));
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    }

    if (!still && !holds.size) schedule();
  }

  function schedule() { raf = requestAnimationFrame(frame); }

  const captionText = (i) => (i >= 0 && suites[i] ? `${pad(i + 1)} · ${suites[i].name}`.toUpperCase() : 'VALIDATION GATE');
  // tmp3 holds the caption anchor (top of the gate)
  const captionX = (tw) => snap(Math.max(heroR + 16, Math.min(tmp3.x - 14, contentR - tw - 40)));
  const captionY = (dy) => Math.max(topLimit + 12, tmp3.y - 8) + dy;
  function caption(i, a, dy) {
    if (a < 0.01) return;
    const label = captionText(i);
    const x0 = captionX(ctx.measureText(label).width);
    // sub-pixel while it drifts so the move is smooth; whole pixels at rest so it is sharp
    const y = captionY(dy);
    const y0 = Math.abs(dy) > 0.05 ? y : snap(y);
    ctx.fillStyle = i >= 0 ? rgb(FLAG, 0.95 * a) : rgb(INK, 0.6 * a);
    ctx.fillText(label, x0 + 14, y0);
    ctx.fillStyle = i >= 0 ? rgb(FLAG, a) : rgb(BLUE, a);
    ctx.fillRect(x0, snap(y0 - 4), 8, Math.max(1.5, hair()));
  }

  // The loop runs only while nothing holds it: tab hidden, hero scrolled away.
  function hold(why, on) {
    if (on) holds.add(why); else holds.delete(why);
    if (dead || still || holds.size || raf) return;
    last = performance.now(); // resume without a jump
    raf = requestAnimationFrame(frame);
  }
  const redraw = () => { if (still && !dead) frame(performance.now()); };

  /* listeners */
  // nobody at the keys for a while: rest on the last frame instead of drawing for an empty room.
  // Any pointer or key wakes it. Sooner without a GPU, where every frame costs CPU
  let idleTimer = 0, wokeAt = -1e9;
  const wake = () => {
    const t = performance.now();
    if (t - wokeAt < 1000 && !holds.has('idle')) return;
    wokeAt = t;
    clearTimeout(idleTimer);
    hold('idle', false);
    idleTimer = setTimeout(() => hold('idle', true), startLite ? 20000 : 60000);
  };
  const onMove = (e) => {
    wake();
    if (e.pointerType !== 'mouse') return;
    const r = hero.getBoundingClientRect();
    lx = e.clientX - r.left; ly = e.clientY - r.top;
    mx = Math.min(1, Math.max(0, lx / Math.max(1, W)));
    my = Math.min(1, Math.max(0, ly / Math.max(1, H)));
  };
  const onLeave = () => { mx = 0.5; my = 0.5; lx = ly = -1e4; };
  const onVisible = () => hold('hidden', document.hidden);
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', wake, { passive: true });
  window.addEventListener('keydown', wake, { passive: true });
  window.addEventListener('wheel', wake, { passive: true });
  document.documentElement.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', onVisible);

  let queued = 0;
  const queueResize = () => {
    if (queued) return;
    queued = requestAnimationFrame(() => { queued = 0; if (!dead) { place(); redraw(); } });
  };
  const observers = [];
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(queueResize);
    ro.observe(hero); ro.observe(root);
    observers.push(ro);
    // exact device pixels, fractional scaling included (125%, 150%)
    try {
      const dro = new ResizeObserver(([e]) => {
        const d = e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
        if (!d || (d.inlineSize === devW && d.blockSize === devH)) return;
        devW = d.inlineSize; devH = d.blockSize;
        fitCanvas(); redraw();
      });
      dro.observe(canvas, { box: 'device-pixel-content-box' });
      observers.push(dro);
    } catch { /* Safari: Math.round(W * devicePixelRatio) is exact there anyway */ }
  }
  if (window.IntersectionObserver) {
    const io = new IntersectionObserver(([e]) => hold('away', !e.isIntersecting));
    io.observe(hero);
    observers.push(io);
  }
  document.fonts?.ready.then(queueResize);

  place();
  if (document.hidden) holds.add('hidden');
  if (still) {
    // settle, then leave one still frame
    for (let i = 0; i < 90; i++) frame(last + i * 16);
  } else {
    wake(); // starts the loop
  }

  return {
    setHover(i) {
      if (i === hoverSuite) return;
      hoverSuite = i;
      if (!still) return;
      cpos.set(ctgt[SHAPE_OF[suites[i]?.id] || 0]);
      cvel.fill(0);
      frame(performance.now());
    },
    setLite(on) { startLite = on; lite = on || lite; },
    // camera dives into the gate; returns the gate centre in viewport px
    launch() {
      busy = true; warpT = 1;
      const r = hero.getBoundingClientRect();
      return { x: r.left + GX, y: r.top + GY };
    },
    cancel() { busy = false; warpT = 0; hold('launch', false); },
    rest(on) { hold('launch', on); },
    destroy() {
      dead = true;
      cancelAnimationFrame(raf); cancelAnimationFrame(queued);
      clearTimeout(idleTimer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('keydown', wake);
      window.removeEventListener('wheel', wake);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', onVisible);
      observers.forEach((o) => o.disconnect());
      rows.replaceChildren();
    },
  };
}
