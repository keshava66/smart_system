/*
 * Pure parts of the validation gate, shared by the renderer (which may run in
 * a worker) and the page side: palette, constants, the core's shapes, sample
 * records and where a record card sits along its lap.
 */

export const pad = (n) => String(n).padStart(2, '0');
export const rnd = (a, b) => a + Math.random() * (b - a);
export const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
export const rgb = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a.toFixed(3)})`;
export const smooth01 = (t) => { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
export const TURN = Math.PI * 2;

// Colours. Light page, so normal blending; additive glow would wash out to white.
export const RED = hex('#eb1700');
export const BLUE = hex('#0f68b2');
export const INK = hex('#312c2a');
export const FLAG = RED;
export const RAW = hex('#ee8b76');
export const DIRTY = hex('#ff6017');
export const CORE = hex('#cd301d');
export const CORE_COLS = [CORE, BLUE, FLAG];
// chips: raw, raw dim, dirty, null, validated, flag, failing field
export const CHIP_RGB = [hex('#e26041'), hex('#ffb4a6'), DIRTY, CORE, hex('#2785c8'), FLAG, hex('#9e0000')];
export const CHIP_BOOST = [0.85, 0.8, 1, 0.22, 0.68, 1, 1];
export const CHIP_AL = [0.22, 0.4, 0.62, 0.85];
export const CORE_ALPHA = [0.14, 0.27, 0.49, 0.81];

export const RG = 2.1;       // gate radius, scene units
export const CN = 1900;      // points in the core
export const CORE_R = 1.3;
export const N = 1200;       // streaking records
export const X0 = -15;       // where records enter
export const X1 = 13;        // and leave
export const FLOOR_Y = -3.6;
export const BUCKETS = 5;
export const KINDS = ['raw', 'dirty', 'clean', 'flag'];
export const CHIP_COLS = 7;
export const VALIDATE_T = 0.32;

// even points on a sphere
export const fib = (j, n) => {
  const y = 1 - ((j + 0.5) / n) * 2, r = Math.sqrt(1 - y * y), a = j * 2.399963;
  return [Math.cos(a) * r, y, Math.sin(a) * r];
};

/* Business Defined Checks: 12 rule nodes on an orb, joined by great-circle arcs
   and wired by spokes to a red core. Signals run out the spokes and hop node to
   node. Kinds: 0 dust, 1 core, 2 node, 3 spoke, 4 arc. Built once per page load. */
let RULE = null;
export function ruleNetwork() {
  if (RULE) return RULE;
  const V = [[0, 1, 0]];
  for (let k = 0; k < 5; k++) V.push([Math.cos(k * 1.2566) * 0.8944, 0.4472, Math.sin(k * 1.2566) * 0.8944]);
  for (let k = 0; k < 5; k++) V.push([Math.cos((k + 0.5) * 1.2566) * 0.8944, -0.4472, Math.sin((k + 0.5) * 1.2566) * 0.8944]);
  V.push([0, -1, 0]);
  // tipped a little, so the spin reads as a slow precession
  for (const v of V) {
    const y = v[1] * Math.cos(0.38) - v[2] * Math.sin(0.38); v[2] = v[1] * Math.sin(0.38) + v[2] * Math.cos(0.38); v[1] = y;
    const x = v[0] * Math.cos(0.22) - v[1] * Math.sin(0.22); v[1] = v[0] * Math.sin(0.22) + v[1] * Math.cos(0.22); v[0] = x;
  }
  const E = [];
  for (let k = 0; k < 5; k++) {
    const u = 1 + k, l = 6 + k;
    E.push([0, u], [u, 1 + ((k + 1) % 5)], [u, l], [u, 6 + ((k + 4) % 5)], [l, 6 + ((k + 1) % 5)], [11, l]);
  }
  const adj = V.map(() => []);
  E.forEach(([a, b], e) => { adj[a].push(e); adj[b].push(e); });

  const T = [];
  const nArc = Math.round(CN * 0.02), nNode = Math.round(CN * 0.0085), nSpoke = Math.round(CN * 0.013), nCore = Math.round(CN * 0.12);
  E.forEach(([a, b], e) => {
    const A = V[a], B = V[b], om = Math.acos(A[0] * B[0] + A[1] * B[1] + A[2] * B[2]), so = Math.sin(om);
    for (let j = 0; j < nArc; j++) {
      const u = 0.07 + (0.86 * j) / (nArc - 1), p = Math.sin((1 - u) * om) / so, q = Math.sin(u * om) / so;
      T.push([A[0] * p + B[0] * q, A[1] * p + B[1] * q, A[2] * p + B[2] * q, 4, e, u]);
    }
  });
  V.forEach((v, n) => {
    for (let j = 0; j < nNode; j++) { const f = fib(j, nNode); T.push([v[0] + f[0] * 0.055, v[1] + f[1] * 0.055, v[2] + f[2] * 0.055, 2, n, 0]); }
    for (let j = 0; j < nSpoke; j++) { const u = j / (nSpoke - 1), r = 0.25 + u * 0.66; T.push([v[0] * r, v[1] * r, v[2] * r, 3, n, u]); }
  });
  for (let j = 0; j < nCore; j++) {
    const f = fib(j, nCore), r = 0.15 * Math.cbrt(0.08 + 0.92 * ((j * 0.618034) % 1));
    T.push([f[0] * r, f[1] * r, f[2] * r, 1, 0, 0]);
  }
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
  RULE = { V, E, adj, pos, kind, el, u };
  return RULE;
}
// point size per kind: dust, core, node, spoke, arc
export const RULE_W = [0.5, 0.6, 1.15, 0.6, 0.9];

// Core shapes: 0 idle sphere, then one per suite (see SHAPE in DqeWelcome).
export const SHAPES = [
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
    return [side * 0.85, ((j % 28) / 27) * 2 - 1, ((Math.floor(j / 28) % 20) / 19) * 1.8 - 0.9];
  },
  // Business rules: the rule network
  (i) => { const R = ruleNetwork(); return [R.pos[i * 3], R.pos[i * 3 + 1], R.pos[i * 3 + 2]]; },
  // IND/CTA: a torus
  (i) => {
    const u = (i / CN) * TURN, v = i * 2.399963 * 7, R0 = 0.8, r = 0.27;
    return [(R0 + r * Math.cos(v)) * Math.cos(u), r * Math.sin(v) * 1.1, (R0 + r * Math.cos(v)) * Math.sin(u)];
  },
  // Safety: a curved shield with a check through it
  (i) => {
    if (i % 9 === 0) {
      const t = Math.random();
      const q = t < 0.35 ? [-0.42 + (t / 0.35) * 0.32, 0.02 - (t / 0.35) * 0.3] : [-0.1 + ((t - 0.35) / 0.65) * 0.6, -0.28 + ((t - 0.35) / 0.65) * 0.68];
      return [-0.4 + rnd(-0.03, 0.03), q[1], -q[0]];
    }
    for (;;) {
      const x = rnd(-1, 1), y = rnd(-1.25, 1);
      const half = y > 0 ? 1 - y * y * 0.12 : Math.cos((Math.min(1, -y / 1.25) * Math.PI) / 2);
      if (Math.abs(x) <= half * 0.9) return [-(0.3 - x * x * 0.35 - y * y * 0.1), y, -x * 0.9];
    }
  },
];
let CTGT = null;
export const coreTargets = () => {
  if (!CTGT) {
    CTGT = SHAPES.map((fn) => {
      const a = new Float32Array(CN * 3);
      for (let i = 0; i < CN; i++) { const v = fn(i); a[i * 3] = v[0] * CORE_R; a[i * 3 + 1] = v[1] * CORE_R; a[i * 3 + 2] = v[2] * CORE_R; }
      return a;
    });
  }
  return CTGT;
};

// Hermite keeps position and speed continuous where the fast crossing meets the slower readable run
const hermite = (t, a, b, da, db) => a + t * (da + t * (3 * (b - a) - 2 * da - db + t * (2 * (a - b) + da + db)));

/** Where a record card is at a point of its lap. phase runs -1.14 to 1.14; 0 is the gate. */
export function rowPosition(path, phase, GX, GY, S) {
  const { level, width, run, rim, extent, compact } = path;
  const u = Math.min(1.14, Math.abs(phase)), sign = phase < 0 ? -1 : 1;
  const v = run / 0.71;
  const inside = rim + 0.5 * width;
  let d;
  if (u < 0.34) d = hermite(u / 0.34, 0, inside + 0.1 * run, 2.25 * S, 0.34 * v);
  else if (u < 0.91) d = inside + (0.1 + (u - 0.34) / 0.71) * run;
  else d = hermite((u - 0.91) / 0.23, inside + 0.1 * run + 0.57 * v, extent - width * 0.465, 0.23 * v, 0.05 * width);
  const f = smooth01(u / 1.14);
  const y = GY + S * (level * ((compact ? 0.68 : 0.94) * smooth01(u / 0.37) + f * (sign < 0 ? 0.74 : 0.51))
    + 0.12 * Math.sin(phase * 3.2 + level * 0.71) + sign * 0.075 * smooth01(u / 0.48));
  return { x: GX + sign * d, y };
}

// record cards: three per level, each crossing the gate once a lap
export const ROW_PERIOD_MS = 3100;
export const ROW_LAP_MS = 3 * ROW_PERIOD_MS;

/** Wall-clock ms, comparable between the page and a worker. */
export const wallNow = () => performance.timeOrigin + performance.now();

/*
 * Frame pacing for the gate. A machine that can't keep up (say 40 fps on a 60 Hz
 * screen) shows frames at 16, 33, 16, 33 ms: judder that reads worse than a
 * steady 30. After two seconds of that the pacer draws on every other display
 * frame, an even rhythm, and every so often tries full speed again, keeping it
 * when it holds. Time-based motion means nothing moves slower, only steadier.
 *
 *   const pacer = createPacer();
 *   // every animation frame: if (pacer.tick(now)) draw(now);
 */
export function createPacer() {
  let vsync = 1000 / 60;
  let lastTick = 0, lastDraw = 0, avg = 1000 / 60;
  let half = false, flip = false, slowFor = 0;
  let probeAt = 0, probeUntil = 0;
  return {
    tick(now) {
      const dt = lastTick ? now - lastTick : vsync;
      lastTick = now;
      // the display's own refresh: rAF fires at it whenever a frame is cheap
      if (dt > 4 && dt < vsync * 1.05) vsync += (dt - vsync) * 0.1;
      if (dt > 250) { lastDraw = 0; return true; }   // back from a pause
      if (half && !probeUntil && now >= probeAt) probeUntil = now + 1200;
      const probing = half && now < probeUntil;
      if (half && !probing) {
        if (probeUntil && now >= probeUntil) {
          // a probe just ended: did full speed hold?
          probeUntil = 0;
          if (avg <= vsync * 1.12) { half = false; slowFor = 0; } else probeAt = now + 20000;
        }
        if (half) {
          flip = !flip;
          if (flip) return false;
        }
      }
      const gap = lastDraw ? now - lastDraw : vsync;
      lastDraw = now;
      if (gap > 0 && gap < 250) avg += (gap - avg) * 0.08;
      if (!half) {
        slowFor = avg > vsync * 1.3 ? slowFor + gap : 0;
        if (slowFor > 2000) { half = true; slowFor = 0; probeAt = now + 10000; }
      }
      return true;
    },
    reset() { lastTick = lastDraw = 0; },
  };
}
