/*
 * The picture behind the IT Checks run dialog, drawn on a canvas.
 *
 * Every dot is a table. A source is a round cluster of its tables, passing ones in the middle and
 * failing ones at the rim, so its health shows before you read a number. Picking a source sends its
 * tables across to Snowflake, where each one takes the next free place in a snow crystal: more
 * tables, bigger crystal.
 *
 * createField() draws and animates; the functions above it are plain geometry with no canvas in them.
 */
import { reducedMotion, subscribeReducedMotion } from '../../utils/motion';

export const MAX_DOTS = 420;            // per source; past this one dot stands for several tables
export const DOT_ORDER = ['PASSED', 'WARNING', 'FAULTY', 'ERROR', 'CRITICAL', 'TABLE_NOT_FOUND', 'TIMEOUT'];
const DOT_RGB = {
  PASSED: [63, 178, 96], WARNING: [227, 155, 0], FAULTY: [255, 96, 23], ERROR: [140, 59, 187],
  CRITICAL: [235, 23, 0], TABLE_NOT_FOUND: [150, 163, 181], TIMEOUT: [150, 163, 181], UNKNOWN: [176, 188, 203],
};
export const dotColor = (status) => `rgb(${(DOT_RGB[status] || DOT_RGB.UNKNOWN).join(',')})`;
const TAU = Math.PI * 2;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (t) => t * t * t * (t * (t * 6 - 15) + 10);
const mix = (a, b, t) => a + (b - a) * t;

// how many tables one dot stands for, so the biggest source still fits
export const tablesPerDot = (counts) => Math.max(1, Math.ceil(Math.max(0, ...counts) / MAX_DOTS));

/**
 * One status per dot for a source with `tables` tables, best results first. `byStatus` counts the
 * results on the page, which can be more or fewer than the last run's tables: it's scaled to fit.
 */
export function dotStatuses(tables, byStatus, perDot = 1) {
  const n = Math.ceil((tables || 0) / perDot);
  const known = DOT_ORDER.map((s) => [s, byStatus?.[s] || 0]).filter(([, c]) => c > 0);
  const total = known.reduce((a, [, c]) => a + c, 0);
  if (!total) return Array(n).fill('UNKNOWN');
  const out = [];
  let seen = 0;
  known.forEach(([s, c]) => {
    seen += c;
    const upTo = Math.round((seen / total) * n);
    while (out.length < upTo) out.push(s);
  });
  return out;
}

// a cluster's radius where the biggest one is 1. Area follows the table count, down to a size you can still hit
export const clusterSize = (n, biggest) => clamp(Math.sqrt(n / Math.max(1, biggest)), 0.42, 1);

const siteCache = { n: 0, sites: [] };
/**
 * The first n places of a six-armed snow crystal on a triangular lattice, in the order it grows.
 * Each: { x, y, r, at (growth time), from (index of the place it grew from, -1 for the seed) }.
 */
export function crystalSites(n) {
  if (siteCache.n >= n) return siteCache.sites.slice(0, n);
  let reach = 4;
  while (1 + 6 * (reach + 0.2 * reach * reach) < n * 1.3) reach += 1;
  const at = new Map();
  const all = [{ id: '0', x: 0, y: 0, r: 0, at: 0, parent: null }];
  at.set('0', 0);
  for (let arm = 0; arm < 6; arm += 1) {
    const a0 = (arm * TAU) / 6 - Math.PI / 2;
    const ax = Math.cos(a0), ay = Math.sin(a0);
    const put = (side, k, j) => {
      const b = a0 + (side * TAU) / 6;
      const x = ax * k + Math.cos(b) * j, y = ay * k + Math.sin(b) * j;
      const id = `${arm}|${side}|${k}|${j}`;
      const parent = j > 0 ? (j === 1 ? `${arm}|0|${k}|0` : `${arm}|${side}|${k}|${j - 1}`) : k > 1 ? `${arm}|0|${k - 1}|0` : '0';
      all.push({ id, x, y, r: Math.hypot(x, y), at: j ? k + j * 1.15 + 0.4 : k, parent });
    };
    for (let k = 1; k <= reach; k += 1) {
      put(0, k, 0);
      if (k % 3 === 0) for (let j = 1; j <= Math.floor(k * 0.62); j += 1) { put(1, k, j); put(-1, k, j); }
    }
  }
  all.sort((p, q) => p.at - q.at || p.r - q.r);
  all.forEach((s, i) => at.set(s.id, i));
  siteCache.sites = all.map((s) => ({ x: s.x, y: s.y, r: s.r, at: s.at, from: s.parent == null ? -1 : at.get(s.parent) }));
  siteCache.n = all.length;
  return siteCache.sites.slice(0, n);
}

// where dot i of n sits in a round cluster of radius 1 (sunflower order: evenly spread, no rows)
export function clusterSite(i, n) {
  const r = Math.sqrt((i + 0.5) / n), a = i * GOLDEN;
  return { x: Math.cos(a) * r, y: Math.sin(a) * r };
}

const DEEP = [8, 74, 138], TIP = [72, 190, 240];
const ICE = Array.from({ length: 24 }, (_, i) => {
  const t = i / 23;
  return `rgb(${DEEP.map((c, k) => Math.round(mix(c, TIP[k], t))).join(',')})`;
});

/**
 * Draws on `canvas` until destroy(). `sources`: [{ id, dots: [status] }].
 */
export function createField(canvas, { sources }) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  let still = reducedMotion();
  let layout = null, raf = 0, last = 0, time = 0, born = 0, dpr = 1;
  let picked = [], hover = null;
  const tilt = { x: 0, y: 0, tx: 0, ty: 0 };

  const biggest = Math.max(1, ...sources.map((s) => s.dots.length));
  const src = sources.map((s, si) => {
    const n = s.dots.length;
    return {
      id: s.id, n, lift: 0, arrived: 0, spin: si % 2 ? -1 : 1, size: clusterSize(n, biggest),
      dots: s.dots.map((status, i) => {
        const c = clusterSite(i, n);
        const a = Math.random() * TAU, far = 0.6 + Math.random() * 1.4;
        return { i, rgb: DOT_RGB[status] || DOT_RGB.UNKNOWN, ux: c.x, uy: c.y, p: 0, wait: 0, slot: -1, sx: 0, sy: 0,
          side: Math.random() * 2 - 1, pace: 0.85 + Math.random() * 0.4, x: 0, y: 0, seen: false, ox: Math.cos(a) * far, oy: Math.sin(a) * far };
      }),
    };
  });
  const total = src.reduce((a, s) => a + s.n, 0);
  const sites = crystalSites(Math.max(total, 1));
  const lastAt = sites[sites.length - 1]?.at || 1;
  const fullReach = sites.reduce((m, s) => Math.max(m, s.r), 1);
  let scale = 0;

  function reslot() {
    let k = 0;
    picked.forEach((id) => {
      const s = src.find((x) => x.id === id);
      s?.dots.forEach((d) => { d.slot = k; k += 1; if (d.p === 0) { d.sx = sites[d.slot].x; d.sy = sites[d.slot].y; } });
    });
    return k;
  }
  let docked = 0;

  function setPicked(ids, { instant = false } = {}) {
    const before = new Set(picked);
    picked = [...picked.filter((id) => ids.includes(id)), ...ids.filter((id) => !before.has(id) && src.some((s) => s.id === id))];
    docked = reslot();
    if (instant) born = time - 9;   // back from the review: everything is already in place, no entrance
    src.forEach((s) => {
      const on = picked.includes(s.id);
      if (on === before.has(s.id)) return;
      s.dots.forEach((d) => {
        if (instant || still) { d.p = on ? 1 : 0; d.wait = 0; }
        else if (d.p === 0 || d.p === 1) d.wait = (d.i / Math.max(1, s.n)) * 0.9 + Math.random() * 0.12;
      });
    });
    wake();
  }

  const reachOf = (n) => { let m = 0; for (let i = 0; i < n; i += 1) if (sites[i].r > m) m = sites[i].r; return m || 1; };

  function measure(next) {
    layout = next;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(next.w * dpr), h = Math.round(next.h * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    wake();
  }

  // a crystal place on screen, turned, tilted, with a ripple of depth running outward
  function project(x, y, at, out) {
    const { core } = layout;
    const a = time * 0.05;
    const cs = Math.cos(a), sn = Math.sin(a);
    const rx = (x * cs - y * sn) * scale, ry = (x * sn + y * cs) * scale;
    const wave = Math.sin(time * 1.5 - at * 0.42);
    const z = wave * core.r * 0.035;
    const tx = tilt.x + Math.sin(time * 0.4) * 0.1, ty = tilt.y + Math.cos(time * 0.33) * 0.12;
    const y1 = ry * Math.cos(tx) - z * Math.sin(tx), z1 = ry * Math.sin(tx) + z * Math.cos(tx);
    const x2 = rx * Math.cos(ty) + z1 * Math.sin(ty), z2 = -rx * Math.sin(ty) + z1 * Math.cos(ty);
    const k = 760 / (760 + z2);
    out.x = core.x + x2 * k; out.y = core.y + y1 * k; out.k = k; out.wave = wave; out.a = a;
    return out;
  }

  function hexagon(x, y, r, a) {
    for (let i = 0; i < 6; i += 1) {
      const t = a + (i * TAU) / 6;
      if (i) ctx.lineTo(x + Math.cos(t) * r, y + Math.sin(t) * r); else ctx.moveTo(x + Math.cos(t) * r, y + Math.sin(t) * r);
    }
    ctx.closePath();
  }
  function paint(list, style) {
    ctx.fillStyle = style;
    ctx.beginPath();
    for (let i = 0; i < list.length; i += 3) dot(list[i], list[i + 1], list[i + 2]);
    ctx.fill();
  }
  const dot = (x, y, r) => { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, TAU); };

  const P = { x: 0, y: 0, k: 1, wave: 0, a: 0 }, Q = { x: 0, y: 0, k: 1, wave: 0, a: 0 };

  function frame(dt) {
    const { w, h, core } = layout;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const ease = still ? 1 : 1 - Math.exp(-dt * 4.5);
    tilt.x = mix(tilt.x, tilt.tx, ease * 0.6); tilt.y = mix(tilt.y, tilt.ty, ease * 0.6);
    const n = docked;
    const reach = n ? reachOf(n) : fullReach;
    const want = (core.r * (n ? 0.62 + 0.38 * (reach / fullReach) : 1)) / reach;
    scale = scale && !still ? mix(scale, want, ease * 0.5) : want;
    const age = still ? 9 : time - born;

    // soft light under the crystal, so it floats. It ends at the ring, so the blue stays with Snowflake
    const glow = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, core.r * 1.08);
    glow.addColorStop(0, `rgba(120,205,245,${n ? 0.3 : 0.14})`);
    glow.addColorStop(0.55, `rgba(150,215,248,${n ? 0.12 : 0.05})`);
    glow.addColorStop(1, 'rgba(160,220,250,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(core.x - core.r * 1.1, core.y - core.r * 1.1, core.r * 2.2, core.r * 2.2);

    // the whole crystal, faintly, to show what it would be with every table
    ctx.fillStyle = 'rgba(96,140,178,.26)';
    ctx.beginPath();
    const lim = (core.r * 1.02) / scale;
    for (let i = n; i < sites.length; i += 1) {
      const s = sites[i];
      if (s.r > lim) continue;
      const show = clamp((age - 0.25 - s.at * 0.03) * 3, 0, 1);
      if (!show) continue;
      project(s.x, s.y, s.at, P);
      dot(P.x, P.y, 0.95 * P.k * show);
    }
    ctx.fill();

    streams(age);

    const flying = [];
    const homes = new Map();
    const placed = Array.from({ length: ICE.length }, () => []);
    let bonds = null;
    src.forEach((s) => {
      const at = layout.src[s.id];
      if (!at || !s.n) return;
      const on = picked.includes(s.id);
      s.lift = mix(s.lift, hover === s.id ? 1 : 0, ease);
      const R = at.r * s.size * (1 + s.lift * 0.07);
      const size = clamp((R / Math.sqrt(s.n)) * 0.66, 1.15, 5);
      const turn = still ? 0 : time * 0.05 * s.spin;
      const cs = Math.cos(turn), sn = Math.sin(turn);
      const ghost = new Map();
      let arrived = 0;
      s.dots.forEach((d) => {
        // home
        const breathe = still ? 1 : 1 + 0.018 * Math.sin(time * 1.6 + d.i * 0.21) + s.lift * 0.03 * Math.sin(time * 6 - d.i * 0.09);
        let hx = at.x + (d.ux * cs - d.uy * sn) * R * breathe, hy = at.y + (d.ux * sn + d.uy * cs) * R * breathe;
        const arrive = smooth(clamp((age - 0.05 - (d.i / s.n) * 0.35) / 0.95, 0, 1));
        if (arrive < 1) { hx = mix(at.x + d.ox * at.r * 2.6, hx, arrive); hy = mix(at.y + d.oy * at.r * 2.2, hy, arrive); }
        // progress
        if (d.wait > 0) d.wait -= dt;
        else d.p = clamp(d.p + ((on ? 1 : -1) * dt * d.pace) / 1.55, 0, 1);
        if (d.slot >= 0 && on) { const t = sites[d.slot]; d.sx = mix(d.sx, t.x, ease); d.sy = mix(d.sy, t.y, ease); }
        if (d.p > 0) push(ghost, d.rgb, 0.45, hx, hy, Math.max(0.9, size * 0.5));
        if (d.p === 0) { d.seen = false; push(homes, d.rgb, arrive, hx, hy, size); return; }
        const site = sites[Math.max(0, d.slot)];
        project(d.sx, d.sy, site.at, P);
        if (d.p >= 1) {
          arrived += 1; d.seen = false;
          const lift = still ? 0 : clamp(P.wave, 0, 1) * 5;
          placed[clamp(Math.round((site.at / lastAt) * 19 + lift), 0, ICE.length - 1)].push(P.x, P.y, P.k * clamp((age - 0.1 - site.at * 0.03) * 4, 0, 1));
          if (site.from >= 0) { (bonds ||= []).push(d); }
          return;
        }
        // in flight, out along the source's lane, then in to its place in the crystal
        const t = smooth(d.p);
        const dx = core.x - at.x, dy = core.y - at.y;
        const len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len;
        const wide = d.side * len * 0.1;
        const c1x = at.x + dx * 0.42 + nx * wide, c1y = at.y + dy * 0.1 + ny * wide;
        const c2x = at.x + dx * 0.62 - nx * wide * 0.6, c2y = at.y + dy * 0.86 - ny * wide * 0.6;
        const u = 1 - t;
        const x = u * u * u * hx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * P.x;
        const y = u * u * u * hy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * P.y;
        flying.push(d, x, y, t, size, arrive);
      });
      s.arrived = arrived;
      ghost.forEach(paint);   // where its tables came from stays marked, in their colors
    });

    homes.forEach(paint);
    dial(age);   // after the dots, so it counts the ones that just landed

    if (bonds) {
      ctx.strokeStyle = 'rgba(40,140,200,.45)';
      ctx.lineWidth = Math.max(1, scale * 0.2);
      ctx.beginPath();
      bonds.forEach((d) => {
        const s = sites[d.slot], from = sites[s.from];
        project(d.sx, d.sy, s.at, P); project(from.x, from.y, from.at, Q);
        ctx.moveTo(P.x, P.y); ctx.lineTo(Q.x, Q.y);
      });
      ctx.stroke();
    }
    const hr = clamp(scale * 0.5, 1.7, 9);
    const spin = time * 0.05;
    placed.forEach((list, b) => {
      if (!list.length) return;
      ctx.fillStyle = ICE[b];
      ctx.beginPath();
      for (let i = 0; i < list.length; i += 3) hexagon(list[i], list[i + 1], hr * list[i + 2], spin);
      ctx.fill();
    });

    ctx.lineCap = 'round';
    for (let i = 0; i < flying.length; i += 6) {
      const d = flying[i], x = flying[i + 1], y = flying[i + 2], t = flying[i + 3], size = flying[i + 4], alpha = flying[i + 5];
      const c = d.rgb.map((v, k) => Math.round(mix(v, mix(TIP[k], DEEP[k], 0.35), t)));
      const r = mix(size, hr * 0.8, t);
      if (d.seen) {
        ctx.strokeStyle = `rgba(${c.join(',')},${0.28 * alpha})`;
        ctx.lineWidth = r * 1.5;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - (x - d.x) * 3.2, y - (y - d.y) * 3.2); ctx.stroke();
      }
      ctx.fillStyle = `rgba(${c.join(',')},${alpha})`;
      ctx.beginPath(); dot(x, y, r); ctx.fill();
      d.x = x; d.y = y; d.seen = true;
    }
  }

  function push(map, rgb, alpha, x, y, r) {
    const key = `rgba(${rgb.join(',')},${alpha >= 1 ? 1 : alpha.toFixed(1)})`;
    const list = map.get(key) || [];
    if (!list.length) map.set(key, list);
    list.push(x, y, r);
  }

  // the lanes to Snowflake, a hairline each, inked for the picked ones, with light running along it
  function streams(age) {
    const { core } = layout;
    src.forEach((s, si) => {
      const at = layout.src[s.id];
      if (!at) return;
      const on = picked.includes(s.id);
      const dx = core.x - at.x, dy = core.y - at.y;
      if (Math.abs(dy) > Math.abs(dx)) return;   // stacked on a small screen, a lane would run over the labels
      const len = Math.hypot(dx, dy) || 1;
      const r0 = at.r * Math.max(s.size, 0.42) + 10, r1 = core.r + 30;
      if (len < r0 + r1) return;
      const c1 = [at.x + dx * 0.42, at.y + dy * 0.1], c2 = [at.x + dx * 0.62, at.y + dy * 0.86];
      const pt = (t) => {
        const u = 1 - t;
        return [u * u * u * at.x + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * core.x,
          u * u * u * at.y + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * core.y];
      };
      const from = clamp(r0 / len, 0, 0.45), to = 1 - clamp(r1 / len, 0, 0.5);
      const grow = clamp((age - 0.5) * 1.6, 0, 1);
      ctx.beginPath();
      for (let k = 0; k <= 24; k += 1) {
        const [x, y] = pt(mix(from, mix(from, to, grow), k / 24));
        if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      if (on) {
        const g = ctx.createLinearGradient(at.x, at.y, core.x, core.y);
        g.addColorStop(0, 'rgba(235,23,0,.55)'); g.addColorStop(0.55, 'rgba(41,150,215,.55)'); g.addColorStop(1, 'rgba(72,190,240,.7)');
        ctx.strokeStyle = g; ctx.lineWidth = 1.75; ctx.setLineDash([]);
      } else { ctx.strokeStyle = 'rgba(140,130,122,.45)'; ctx.lineWidth = 1; ctx.setLineDash([2, 6]); }
      ctx.stroke();
      ctx.setLineDash([]);
      if (on && !still) {
        for (let k = 0; k < 3; k += 1) {   // comets, a bright head and a tail that thins out
          const head = (time * 0.32 + k / 3 + si * 0.13) % 1;
          const fade = Math.sin(head * Math.PI);
          for (let q = 9; q >= 0; q -= 1) {
            const t = head - q * 0.013;
            if (t < 0) continue;
            const [x, y] = pt(mix(from, to, t));
            ctx.fillStyle = `rgba(${q ? '41,170,228' : '8,104,176'},${(q ? 0.42 * (1 - q / 10) : 0.95) * fade})`;
            ctx.beginPath(); dot(x, y, q ? 2.5 * (1 - q / 13) : 2.8); ctx.fill();
          }
        }
      }
    });
  }

  // ring around the crystal. One arc per source, as long as its share of the tables, filling as they land
  function dial(age) {
    if (!total) return;
    const { core } = layout;
    const R = core.r + 20, gap = 0.05;
    const with_ = src.filter((s) => s.n);
    const room = TAU - gap * with_.length;
    let a = -Math.PI / 2 + gap / 2;
    ctx.lineCap = 'round';
    with_.forEach((s) => {
      const span = (s.n / total) * room;
      const shown = span * clamp((age - 0.3) * 1.3, 0, 1);
      ctx.strokeStyle = hover === s.id ? 'rgba(11,111,164,.7)' : 'rgba(140,130,122,.34)';
      ctx.lineWidth = hover === s.id ? 2 : 1.25;
      ctx.beginPath(); ctx.arc(core.x, core.y, R, a, a + shown); ctx.stroke();
      const part = s.arrived / s.n;
      if (part > 0) {
        ctx.strokeStyle = '#1b8fd0'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(core.x, core.y, R, a, a + span * part); ctx.stroke();
      }
      a += span + gap;
    });
  }

  function tick(now) {
    raf = 0;
    if (!layout) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    if (!still) time += dt;
    frame(dt);
    if (!still) raf = requestAnimationFrame(tick);
  }
  function wake() {
    if (raf || !layout) return;
    last = 0;
    raf = requestAnimationFrame(tick);
  }
  const off = subscribeReducedMotion((v) => {
    still = v;
    if (v) src.forEach((s) => s.dots.forEach((d) => { d.wait = 0; d.p = picked.includes(s.id) ? 1 : 0; }));
    wake();
  });

  return {
    setPicked,
    measure,
    setHover(id) { hover = id; wake(); },
    look(nx, ny) { tilt.ty = nx * 0.32; tilt.tx = ny * 0.32; },   // -1..1 across the stage
    destroy() { cancelAnimationFrame(raf); raf = 0; layout = null; off(); },
  };
}
