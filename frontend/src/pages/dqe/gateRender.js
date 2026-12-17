import {
  BLUE, BUCKETS, CHIP_AL, CHIP_BOOST, CHIP_COLS, CHIP_RGB, CN, CORE_ALPHA, CORE_COLS, CORE_R, DIRTY, FLAG, FLOOR_Y,
  INK, KINDS, N, RAW, RG, ROW_PERIOD_MS, RULE_W, TURN, VALIDATE_T, X0, X1,
  coreTargets, pad, rgb, rnd, rowPosition, ruleNetwork, smooth01, wallNow,
} from './gateMath';

/*
 * Draws the validation gate. No DOM in here: it runs in a worker on an
 * OffscreenCanvas where the browser allows that, so a machine with no GPU paints
 * the scene on its own thread instead of the page's, and on the page's thread
 * as a fallback. The page side (gateScene.js) measures the layout, owns the
 * record cards and the pointer, and sends what changed as plain messages.
 *
 *   const r = createRenderer({ canvas, makeCanvas, still, lite, firstVisit });
 *   r.handle({ t: 'layout', ... });  r.draw(performance.now());
 */
export function createRenderer(o) {
  const { canvas: cv } = o;
  const makeCanvas = o.makeCanvas;
  let ctx = null;
  try { ctx = cv.getContext('2d'); } catch { /* a canvas that can't draw: no scene */ }
  if (!ctx) return null;

  let still = !!o.still;
  let lite = !!o.lite;
  let suites = [];
  let hoverSuite = -1;   // index into suites, for the caption
  let hoverShape = 0;    // core shape, 0 is the idle sphere
  let busy = false;
  let idleLabel = 'VALIDATION GATE';
  let idleAlert = false;

  const RULES = ruleNetwork();
  const ctgt = coreTargets();

  // ---------------------------------------------------------------- layout (sent by the page)
  let W = 1, H = 1, GX = 0, GY = 0, S = 1, dim = false, topLimit = 16, heroR = 0, contentR = 0;
  let density = lite ? 0.69 : 1;
  let DPR = 1, sceneLeft = 0, Z = 1;
  const snap = (v) => Math.round(v * DPR) / DPR;
  const hair = () => Math.max(1, Math.round(DPR)) / DPR;
  function applyLayout(m) {
    ({ W, H, Z, GX, GY, S, dim, topLimit, heroR, contentR, sceneLeft } = m);
    if (cv.width !== m.bw || cv.height !== m.bh) { cv.width = m.bw; cv.height = m.bh; }
    DPR = m.bw / Math.max(1, W - sceneLeft);
    ctx.setTransform(DPR, 0, 0, m.bh / Math.max(1, H), -sceneLeft * DPR, 0);
  }

  // ---------------------------------------------------------------- record beams
  // The record cards are DOM on the page; here only the short beam that carries
  // each one across the gate. The page sends the cards' lap paths and their clock.
  let rowPaths = [];
  let rowClock = { at: 0, wall: 0, running: false };
  function drawBeams(alpha) {
    if (!rowPaths.length || alpha < 0.01) return;
    const ms = rowClock.at + (rowClock.running ? wallNow() - rowClock.wall : 0);
    const recordClock = ms / ROW_PERIOD_MS;
    for (const slot of rowPaths) {
      const clock = recordClock + slot.offset;
      const phase = clock - Math.floor(clock / 3) * 3 - 1.5;
      if (Math.abs(phase) > 0.22 || (slot.path.compact && !slot.level)) continue;
      const fade = smooth01((0.22 - Math.abs(phase)) / 0.102);
      const pos = rowPosition(slot.path, phase, GX, GY, S);
      const tail = rowPosition(slot.path, phase - 0.043, GX, GY, S);
      const k = smooth01((phase + 0.036) / 0.072);
      const hue = Math.round(247 - 221 * k) + ',' + Math.round(70 + 72 * k) + ',' + Math.round(37 + 187 * k);
      ctx.save();
      ctx.globalAlpha = alpha * fade;
      const beam = ctx.createLinearGradient(tail.x, tail.y, pos.x, pos.y);
      beam.addColorStop(0, 'rgba(' + hue + ',0)');
      beam.addColorStop(0.82, 'rgb(' + hue + ')');
      beam.addColorStop(1, 'white');
      ctx.lineWidth = S * 0.047; ctx.strokeStyle = beam;
      ctx.beginPath(); ctx.moveTo(tail.x, tail.y); ctx.lineTo(pos.x, pos.y); ctx.stroke();
      const kq = Math.round(k * 8) / 8;
      shine(pos.x, pos.y, 0.21 * S, 'rgb(' + Math.round(247 - 221 * kq) + ',' + Math.round(70 + 72 * kq) + ',' + Math.round(37 + 187 * kq) + ')');
      ctx.fillStyle = 'white'; ctx.beginPath(); ctx.arc(pos.x, pos.y, 0.042 * S, 0, TURN); ctx.fill();
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- camera
  let yaw = 0.82, pitch = -0.145, D = 10, cyw = 1, syw = 0, cp = 1, sp = 0;
  let mx = 0.5, my = 0.5;
  let lx = -1e4, ly = -1e4;          // pointer, root coordinates
  let lensX = 0, lensY = 0, lensA = 0;
  const tmp = {}, tmp2 = {}, tmp3 = {};

  function proj(x, y, z, out) {
    const x1 = x * cyw + z * syw;
    const z1 = -x * syw + z * cyw;
    const y1 = y * cp - z1 * sp;
    const z2 = y * sp + z1 * cp;
    const d = z2 + D;
    out.ok = d > 0.35;
    const k = 10 / (d > 0.35 ? d : 0.35);
    out.x = GX + x1 * k * S;
    out.y = GY - y1 * k * S;
    out.z = z2;
    out.k = k;
    return out;
  }

  // ---------------------------------------------------------------- core
  const cvel = new Float32Array(CN * 3), cdelay = new Float32Array(CN);
  const cpos = new Float32Array(CN * 3), cspd = new Float32Array(CN), cflag = new Float32Array(CN).fill(-99);
  let morphT = 0, lastShape = 0;
  const FLOOR_SHADES = 8;
  const floorPaths = [];
  const firstVisit = !!o.firstVisit;
  for (let i = 0; i < CN; i++) {
    // starts scattered, the boot pulls everything in (closer on a return visit)
    const a = rnd(0, TURN), b = Math.acos(rnd(-1, 1)), d = still ? 0 : firstVisit ? rnd(3, 7) : rnd(1.4, 2.6);
    cpos[i * 3] = Math.sin(b) * Math.cos(a) * d; cpos[i * 3 + 1] = Math.cos(b) * d; cpos[i * 3 + 2] = Math.sin(b) * Math.sin(a) * d;
    cspd[i] = rnd(6.2, 9.2);
  }
  for (let i = 0; i < CN; i++) cdelay[i] = (ctgt[0][i * 3] / CORE_R + 1) * 0.12 + Math.random() * 0.06;
  // a still scene opens on the finished sphere, not the points' starting spot
  if (still) cpos.set(ctgt[0]);
  const drawRank = Float32Array.from({ length: CN }, () => Math.random());
  let spinAng = 0;
  const cb = [0, 1, 2].map(() => CORE_ALPHA.map(() => ({ n: 0, d: new Float32Array(CN * 3) })));

  // rule network signals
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
        // the node fires; about 1 in 6 catches a violation; the signal usually hops on
        p.hit = true;
        const n = p.arc ? p.to : p.id;
        ruleFire[n] = time; ruleRed[n] = Math.random() < 0.16 ? 1 : 0;
        if (p.hops > 0 && Math.random() < 0.8) {
          const opts = RULES.adj[n].filter((e) => !p.arc || e !== p.id);
          const e = opts[(Math.random() * opts.length) | 0], [a, b] = RULES.E[e];
          pulses.push({ arc: true, id: e, dir: a === n ? 1 : -1, to: a === n ? b : a, t: 0, dur: 0.6, hops: p.hops - 1 });
        }
      }
      if (p.t > 1.22) { pulses.splice(k, 1); continue; }
      if (p.arc) { arcHead[p.id] = p.t; arcDir[p.id] = p.dir; } else spokeHead[p.id] = p.t;
    }
  }

  // ---------------------------------------------------------------- records
  const LANES = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 4; c++) LANES.push([(r - 3.5) * 0.345, (c - 1.5) * 0.45]);
  const recs = [];
  function reset(p, anywhere) {
    p.x = anywhere ? X0 + ((X1 - X0) * (recs.length + Math.random())) / N : X0 - rnd(0, 3);
    p.th = rnd(0, TURN);
    p.rho = Math.sqrt(Math.random());
    p.v = rnd(2.15, 3.95);
    p.ph = rnd(0, TURN);
    p.dirty = Math.random() < 0.2;
    // field states: 0 value, 1 value (dimmer), 2 dirty value, 3 null
    p.cells = p.cells || new Uint8Array(4);
    p.cells[0] = 0;
    for (let c = 1; c < 4; c++) p.cells[c] = Math.random() < 0.35 ? 1 : 0;
    if (p.dirty) {
      const c = 1 + ((Math.random() * 3) | 0);
      p.cells[c] = Math.random() < 0.7 ? 2 : 3;
      if (Math.random() < 0.3) p.cells[1 + (c % 3)] = 2;
    }
    p.badCell = 1 + ((Math.random() * 3) | 0);
    p.cross = -9;
    p.flag = Math.random() < 0.005;
    p.lane = LANES[(Math.random() * LANES.length) | 0];
    p.state = 0;
    p.age = 0;
    if (anywhere && p.x > 0) {
      if (p.flag) p.x = -rnd(0, 6);
      else { p.state = 1; p.y0 = p.lane[0]; p.z0 = p.lane[1]; }
    }
    return p;
  }
  for (let i = 0; i < N; i++) recs.push(reset({}, true));

  // inbound records swirl in a wide cone that narrows into the gate
  function inbound(p, x, t, out) {
    const f = x < 0 ? x / X0 : 0;
    const rad = RG * 0.77 * p.rho * (1 + f * 2.33);
    const a = p.th + Math.sin(t * 0.5 + p.ph + x * 0.33) * 0.7 * f;
    out.x = x;
    out.y = rad * Math.cos(a) + Math.sin(x * 0.8 + p.ph) * 0.7 * f;
    out.z = rad * Math.sin(a);
  }
  // outbound records ease from where they crossed into their lane
  function outbound(p, x, out) {
    const k = Math.min(1, Math.max(0, x / 2.4));
    const e = k * k * (3 - 2 * k);
    out.x = x;
    out.y = p.y0 + (p.lane[0] - p.y0) * e;
    out.z = p.z0 + (p.lane[1] - p.z0) * e;
  }

  const bursts = [];
  function caught() {
    for (let k = 0; k < 3; k++) cflag[(Math.random() * CN) | 0] = time;
    if (!still && (!bursts.length || bursts[bursts.length - 1].t > 0.65)) bursts.push({ t: 0 });
  }

  const SB = {};
  for (const k of KINDS) SB[k] = Array.from({ length: BUCKETS }, () => ({ n: 0, d: new Float32Array(N * 4) }));
  const CB = Array.from({ length: CHIP_COLS }, () => Array.from({ length: 4 }, () => ({ n: 0, d: new Float32Array(N * 5 * 4) })));
  function pushCell(col, ai, x, y, w, h) {
    const b = CB[col][ai], q = b.n * 4;
    b.d[q] = x; b.d[q + 1] = y; b.d[q + 2] = w; b.d[q + 3] = h; b.n++;
  }
  function pushChip(p, x, y, k, a) {
    // chips fade out before they reach the hero text
    a *= Math.min(1, Math.max(0, (x - heroR * 0.85) / 220));
    if (a < 0.04) return;
    const w = Math.max(6 * Z, Math.min(19 * Z, 0.205 * S * k)), h = Math.max(2 * Z, Math.min(5 * Z, w * 0.21));
    const cw = (w - 3 * Z) / 4, x0 = x - w, y0 = y - h / 2;
    const ai = Math.min(3, (a * 4) | 0);
    if (p.state === 2) {
      for (let c = 0; c < 4; c++) pushCell(c === p.badCell ? 6 : 5, 3, x0 + c * (cw + Z), y0, cw, h);
      return;
    }
    // past the gate the fields turn clean one by one, left to right
    const done = p.state === 1 ? ((time - p.cross) / VALIDATE_T) * 4 : -1;
    for (let c = 0; c < 4; c++) {
      const col = c < done ? 4 : p.cells[c];
      pushCell(col, col === 4 ? Math.max(ai, 2) : ai, x0 + c * (cw + Z), y0, cw, h);
    }
    if (done >= 4) pushCell(4, 3, x + 2, y - 1, 2, 2);
  }

  // small field fragments ride the outer fibres; the lettering is drawn once
  const WORDS = ['01101', 'CTA', '1010', 'IND', '11010', 'AE', '0101', 'SUB', '10011', '1101', '0011', '01001'];
  const textAtlas = makeCanvas(144, 40 * WORDS.length * 2);
  const atlas = textAtlas.getContext('2d');
  if (atlas) {
    atlas.font = '600 22px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';
    for (let side = 0; side < 2; side++) {
      atlas.fillStyle = side ? '#076cba' : '#dd4b30';
      WORDS.forEach((word, i) => atlas.fillText(word, 0, (side * WORDS.length + i) * 40 + 27));
    }
  }
  // the lettering is scaled to its on-screen size once, so each frame copies it 1:1
  let bitsAtlas = null;
  function scaledBits(unit) {
    const key = `${unit}|${DPR}`;
    if (bitsAtlas && bitsAtlas.key === key) return bitsAtlas;
    const rowH = Math.max(1, Math.round(20 * unit * DPR)), colW = Math.max(1, Math.round(72 * unit * DPR));
    const c = makeCanvas();
    c.width = colW; c.height = rowH * WORDS.length * 2;
    const g = c.getContext('2d');
    if (!g) return null;
    g.imageSmoothingQuality = 'high';
    g.drawImage(textAtlas, 0, 0, 144, textAtlas.height, 0, 0, colW, c.height);
    bitsAtlas = { key, canvas: c, rowH, colW };
    return bitsAtlas;
  }
  function fieldBits(alpha) {
    if (alpha < 0.02 || !atlas) return;
    const unit = Math.min(1.05 * Z, S / 72);
    const sheet = scaledBits(unit);
    if (!sheet) return;
    const w = sheet.colW / DPR, h = sheet.rowH / DPR;
    const count = dim ? 9 : 17;
    ctx.save();
    for (let side = 0; side < 2; side++) {
      const span = (side ? W - GX : GX - heroR) - 1.72 * S;
      for (let j = 0; j < count; j++) {
        const phase = (j * 0.618034 + time * (0.19 + 0.043 * (j % 5)) + side * 0.18) % 1;
        const v = side ? phase : 1 - phase;
        const x = GX + (side ? 1 : -1) * (1.72 * S + span * v);
        const lane = (((j * 7) % 19) - 9) / 9;
        const y = GY + S * (lane * (1.48 + v * 0.98) + Math.sin(time * 0.56 + j * 1.7 + v * 3) * 0.23 + (side ? 0.16 : -0.19));
        const edge = smooth01(v / 0.11) * smooth01((1 - v) / 0.18);
        const a = alpha * edge * (0.3 + (0.26 * (j % 3)) / 2);
        if (a < 0.01) continue;
        ctx.globalAlpha = a;
        const row = side * WORDS.length + ((j * 5) % WORDS.length);
        ctx.drawImage(sheet.canvas, 0, row * sheet.rowH, sheet.colW, sheet.rowH, snap(x - 12 * unit), snap(y - 10 * unit), w, h);
      }
    }
    ctx.restore();
  }

  function ringPath(r, a0, a1, xo, n, into) {
    n = Math.max(n, Math.ceil((a1 - a0) * Math.sqrt(r * S * DPR * 1.8)));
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

  // Frame budget watchdog: a sustained slowdown (not a hiccup) draws fewer core
  // points. Resolution never drops. Measured against the display's own refresh.
  let vsync = 16.7, avgMs = 16.7, slowFor = 0, fastFor = 0;
  function watchdog(ms) {
    vsync = Math.min(1000 / 60, vsync + (Math.min(ms, 50) - vsync) * (ms < vsync ? 0.1 : 0.004));
    avgMs += (Math.min(ms, 50) - avgMs) * 0.05;
    if (avgMs > vsync * 1.28) { slowFor += ms; fastFor = 0; }
    else { slowFor = 0; fastFor = avgMs < vsync * 1.08 ? fastFor + ms : 0; }
    if (!lite && slowFor > 1100) { lite = true; slowFor = 0; }
    else if (lite && !o.lite && fastFor > 4000) { lite = false; fastFor = 0; }
  }

  // ---------------------------------------------------------------- the housing
  function strokePath(c, path, color, width) { c.strokeStyle = color; c.lineWidth = width; c.stroke(path); }
  // a soft glow is painted once per colour and stretched to size after that
  const glows = new Map();
  function shine(x, y, r, color) {
    let sprite = glows.get(color);
    if (!sprite) {
      sprite = makeCanvas();
      sprite.width = sprite.height = 128;
      const g = sprite.getContext('2d');
      if (g) {
        const glow = g.createRadialGradient(64, 64, 0, 64, 64, 64);
        glow.addColorStop(0, color); glow.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = glow; g.fillRect(0, 0, 128, 128);
      }
      if (glows.size > 24) glows.clear();
      glows.set(color, sprite);
    }
    ctx.drawImage(sprite, x - r, y - r, 2 * r, 2 * r);
  }
  function renderDial(c, front, alpha) {
    if (alpha < 0.01) return;
    const first = front ? Math.PI : 0, last = first + Math.PI;
    const unit = S / 66;
    c.save(); c.globalAlpha = alpha; c.lineCap = 'butt';
    const metal = c.createLinearGradient(GX - S, GY - 2.45 * S, GX + S, GY + 2.45 * S);
    ['#9d9a9d', '#ffffff', '#f7dad5', '#cc7566', '#fffdfc', '#efa898', '#fff', '#ffe7e2', '#af8682', '#fffcfa', '#d4d8e3'].forEach((col, i) => metal.addColorStop(i / 10, col));
    const ruby = c.createLinearGradient(GX + S * 0.78, GY - 2.45 * S, GX - S * 0.78, GY + 2.45 * S);
    ['#fff1df', '#ff634c', '#ed1805', '#ff8365', '#fff3dc', '#ff3720', '#c20e00', '#ff694f', '#ed1700', '#b20c00', '#ff7863'].forEach((col, i) => ruby.addColorStop(i / 10, col));
    const shell = ringPath(RG * 1.063, first, last, -0.035, 100);
    strokePath(c, shell, 'rgba(245,67,36,.07)', 33 * unit);
    strokePath(c, shell, 'rgba(222,96,69,.27)', 17 * unit);
    strokePath(c, shell, metal, 15 * unit);
    strokePath(c, shell, 'rgba(255,255,255,.78)', 12 * unit);
    strokePath(c, shell, ruby, 7 * unit);
    strokePath(c, shell, 'rgba(255,243,233,.66)', 2.1 * unit);
    strokePath(c, ringPath(RG * 0.997, first, last, 0.03, 64), ruby, 2.2 * unit);
    strokePath(c, ringPath(RG * 1.11, first, last, 0.006, 64), '#fffcfa', 1.8 * unit);
    strokePath(c, ringPath(RG * 1.138, first, last, -0.1, 64), metal, 1.2 * unit);
    strokePath(c, ringPath(RG * 0.945, first, last, 0.075, 64), 'rgba(238,46,17,.45)', 1.05 * unit);
    if (!front) {
      strokePath(c, ringPath(RG * 1.2, 0, TURN, -0.12, 64), 'rgba(213,82,56,.25)', unit);
      strokePath(c, ringPath(RG * 1.35, 0, TURN, -0.12, 64), 'rgba(210,123,102,.32)', 0.8 * unit);
      strokePath(c, ringPath(RG * 1.39, 0, TURN, -0.12, 64), 'rgba(254,254,255,.94)', 1.8 * unit);
      strokePath(c, ringPath(RG * 0.858, 0, TURN, 0.1, 64), 'rgba(52,138,213,.43)', unit);
    }
    c.restore();
  }
  // The polished rim is costly to paint (wide gradient strokes), so each half is
  // cached as a bitmap. The rim is a ring seen side on: turning the camera mostly
  // narrows or widens it, in proportion to sin(yaw). Between rebuilds the bitmap
  // is stretched by exactly that ratio, so it follows the camera every frame; it
  // is only repainted after a real move, and the two halves on different frames.
  // The launch zoom is the one time it's drawn live.
  let frameNo = 0;
  let prevYaw = 0, lastYaw = 0;
  const rimLayers = [0, 1].map(() => ({ surface: makeCanvas(), yaw: NaN, pitch: NaN, valid: false, at: -99 }));
  function dial(front, alpha) {
    if (alpha < 0.01) return;
    const layer = rimLayers[+front];
    if (Math.abs(D - 10) > 0.002) {
      layer.valid = false;
      renderDial(ctx, front, alpha);
      return;
    }
    const surface = layer.surface;
    const drift = Math.abs(layer.yaw - yaw) + 2 * Math.abs(layer.pitch - pitch);
    const stale = !layer.valid || layer.radius !== S || layer.ratio !== DPR || layer.gx !== GX || layer.gy !== GY;
    // a settled camera gets a fresh, exact rim; a moving one a stretched copy
    const settled = drift > 0.0004 && frameNo - layer.at > 6 && Math.abs(lastYaw - yaw) < 0.0002;
    if (stale || drift > 0.2 || (settled && (frameNo + (front ? 1 : 0)) % 2 === 0)) {
      const radius = Math.ceil(S * 3.45 * DPR), halfWidth = Math.ceil(S * 2.84 * DPR);
      if (surface.width !== halfWidth * 2 || surface.height !== radius * 2) { surface.width = halfWidth * 2; surface.height = radius * 2; }
      const pen = surface.getContext('2d');
      if (!pen) { renderDial(ctx, front, alpha); return; }
      pen.setTransform(1, 0, 0, 1, 0, 0);
      pen.clearRect(0, 0, surface.width, surface.height);
      pen.setTransform(DPR, 0, 0, DPR, halfWidth - GX * DPR, radius - GY * DPR);
      renderDial(pen, front, 1);
      Object.assign(layer, { yaw, pitch, valid: true, ratio: DPR, radius: S, gx: GX, gy: GY, at: frameNo });
    }
    const w = surface.width / DPR, h = surface.height / DPR;
    const sy = Math.sin(yaw);
    const sx = Math.abs(Math.sin(layer.yaw)) > 0.05 ? sy / Math.sin(layer.yaw) : 1;
    const shear = Math.abs(sy) > 0.05 ? (Math.cos(yaw) / sy) * (pitch - layer.pitch) : 0;
    ctx.globalAlpha = alpha;
    // under a third of a device pixel of distortion at the rim's edge: a plain copy, the cheap path
    if ((Math.abs(sx - 1) + Math.abs(shear)) * (w / 2) * DPR < 0.34) {
      ctx.drawImage(surface, snap(GX - w / 2), snap(GY - h / 2), w, h);
    } else {
      ctx.save();
      // only while the camera moves, and the stretch is under a percent: nearest
      // sampling looks the same here and spares a CPU resampling two big images
      ctx.imageSmoothingEnabled = false;
      ctx.transform(sx, shear, 0, 1, GX - sx * GX, -shear * GX);
      ctx.drawImage(surface, GX - w / 2, GY - h / 2, w, h);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  // Each side is three bundles of fibres. The travelling highlights sample the
  // same cubic, so they stay on their fibre whatever the camera does.
  // Without a GPU every stroke is painted by the CPU, so the 78 fibres go out as
  // three batched paths per side, and each highlight is one pre-drawn comet
  // turned to its fibre's slope instead of a fresh gradient every frame.
  const FIBRE_HUE = ['255,81,47', '35,136,213'];
  const comets = [null, null];
  // The fibres' fade along x, as gradient stops. A gradient-shaded stroke makes a
  // CPU work out a colour for every pixel, so each fibre is cut into BANDS exact
  // pieces (its control points are evenly spaced in x, so x maps straight to the
  // curve's t) and each piece is stroked in one flat colour sampled from the fade.
  const FADE = [[[0, 0], [0.16, 0.21], [0.48, 0.46], [0.85, 0.13], [1, 0]], [[0, 0], [0.16, 0.21], [0.48, 0.46], [0.85, 0.34], [1, 0.32]]];
  const BANDS = 12;
  const fadeAt = (stops, t) => {
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) { const [t0, a0] = stops[i - 1], [t1, a1] = stops[i]; return a0 + ((a1 - a0) * (t - t0)) / (t1 - t0); }
    }
    return stops[stops.length - 1][1];
  };
  const BAND_STYLE = [0, 1].map((side) => Array.from({ length: BANDS }, (_, k) => `rgba(${FIBRE_HUE[side]},${fadeAt(FADE[side], (k + 0.5) / BANDS).toFixed(3)})`));
  // the piece of a cubic between t0 and t1, appended to path
  function cubicPiece(path, p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y, t0, t1) {
    const at = (t) => {
      const u = 1 - t;
      return [u * u * u * p0x + 3 * u * u * t * p1x + 3 * u * t * t * p2x + t * t * t * p3x,
        u * u * u * p0y + 3 * u * u * t * p1y + 3 * u * t * t * p2y + t * t * t * p3y];
    };
    const slope = (t) => {
      const u = 1 - t;
      return [3 * u * u * (p1x - p0x) + 6 * u * t * (p2x - p1x) + 3 * t * t * (p3x - p2x),
        3 * u * u * (p1y - p0y) + 6 * u * t * (p2y - p1y) + 3 * t * t * (p3y - p2y)];
    };
    const [ax, ay] = at(t0), [bx, by] = at(t1), [dax, day] = slope(t0), [dbx, dby] = slope(t1), h = (t1 - t0) / 3;
    path.moveTo(ax, ay);
    path.bezierCurveTo(ax + dax * h, ay + day * h, bx - dbx * h, by - dby * h, bx, by);
  }
  // a comet: fading tail, white tip, coloured head dot. Drawn once per size.
  function comet(side, u) {
    const key = `${u}|${DPR}`;
    if (comets[side] && comets[side].key === key) return comets[side];
    const tail = 32 * u, head = 2.18 * u, pad = 1;
    const w = tail + head + pad * 2, h = Math.max(2.6 * u, head * 2) + pad * 2;
    const c = makeCanvas();
    c.width = Math.max(1, Math.ceil(w * DPR)); c.height = Math.max(1, Math.ceil(h * DPR));
    const g = c.getContext('2d');
    if (!g) return null;
    g.scale(DPR, DPR);
    const hue = FIBRE_HUE[side], cy = h / 2, x0 = pad, x1 = pad + tail;
    const ray = g.createLinearGradient(x0, 0, x1, 0);
    ray.addColorStop(0, 'rgba(' + hue + ',0)'); ray.addColorStop(0.83, 'rgba(' + hue + ',1)'); ray.addColorStop(1, '#fff');
    g.strokeStyle = ray; g.lineWidth = 2.6 * u; g.lineCap = 'round';
    g.beginPath(); g.moveTo(x0, cy); g.lineTo(x1, cy); g.stroke();
    g.fillStyle = 'rgb(' + hue + ')';
    g.beginPath(); g.arc(x1, cy, head, 0, TURN); g.fill();
    comets[side] = { key, canvas: c, w, h, tipX: x1 };
    return comets[side];
  }
  function flowField(alpha) {
    if (alpha < 0.01) return;
    const u = S / 66;
    ctx.save(); ctx.globalAlpha = alpha; ctx.lineCap = 'round';
    for (let side = 0; side < 2; side++) {
      const sign = side ? 1 : -1;
      const length = (side ? W - GX : GX - heroR) + S * 0.7;
      const start = GX - sign * S * 0.12;
      const end = start + sign * length;
      const wave = time * 0.65 + side;
      const thin = Array.from({ length: BANDS }, () => new Path2D());
      const thick = Array.from({ length: BANDS }, () => new Path2D());
      const white = new Path2D();
      const lights = [];
      for (let bundle = 0; bundle < 3; bundle++) {
        const bend = bundle - 1;
        const count = 13;
        for (let j = 0; j < count; j++) {
          const n = (j / (count - 1) - 0.5) * 2;
          const f = wave + bundle * 2.2 + n * 0.9;
          const a = GY + S * (bend * 0.45 + n * 0.16);
          const b = GY + S * (bend * 0.53 + n * 0.21 + Math.sin(f) * (side ? 0.16 : 0.6));
          const c = GY + S * (bend * (side ? 1.69 : 2.65) + n * (side ? 0.43 : 0.65) + Math.sin(f - 1) * (side ? 0.44 : 1.38));
          const d = GY + S * (bend * (side ? 1.61 : 2.12) + n * (side ? 0.66 : 1.35) + Math.cos(f) * (side ? 0.48 : 1.48) + (side ? 0.81 : -0.97));
          const x1 = start + (sign * length) / 3, x2 = start + (sign * length * 2) / 3;
          if (j % 4 === 2) {
            white.moveTo(start, a); white.bezierCurveTo(x1, b, x2, c, end, d);
          } else {
            const set = j % 3 === 0 ? thick : thin;
            for (let k = 0; k < BANDS; k++) cubicPiece(set[k], start, a, x1, b, x2, c, end, d, k / BANDS, (k + 1) / BANDS);
          }
          if (j % 3 !== 0) continue;
          const progress = (time * (0.23 + 0.012 * j) + bundle * 0.31 + j * 0.3819) % 1;
          const v = side ? progress : 1 - progress, q = 1 - v;
          const opacity = smooth01((v - 0.13) / 0.2) * smooth01((1 - v) / 0.15);
          if (opacity < 0.03) continue;
          const x = start + sign * length * v, y = q * q * q * a + 3 * q * q * v * b + 3 * q * v * v * c + v * v * v * d;
          const slope = (sign * 3 * (q * q * (b - a) + 2 * q * v * (c - b) + v * v * (d - c))) / length;
          lights.push(x, y, slope, opacity);
        }
      }
      // butt ends, so neighbouring pieces meet without a darker overlap
      ctx.lineCap = 'butt';
      for (let k = 0; k < BANDS; k++) {
        ctx.strokeStyle = BAND_STYLE[side][k];
        ctx.lineWidth = u * 0.68; ctx.stroke(thin[k]);
        ctx.lineWidth = u * 1.05; ctx.stroke(thick[k]);
      }
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(255,255,255,.93)'; ctx.lineWidth = u * 1.6; ctx.stroke(white);
      const sprite = comet(side, u);
      if (!sprite) continue;
      for (let k = 0; k < lights.length; k += 4) {
        const x = lights[k], y = lights[k + 1];
        ctx.save();
        ctx.globalAlpha = alpha * lights[k + 3];
        ctx.translate(x, y); ctx.rotate(Math.atan2(lights[k + 2], 1));
        ctx.drawImage(sprite.canvas, -sprite.tipX, -sprite.h / 2, sprite.w, sprite.h);
        ctx.restore();
      }
    }
    ctx.restore();
  }

  // the glass ball's fill and rim, painted once per size
  let globe = null;
  function globeSprite(r) {
    const key = `${r}|${DPR}`;
    if (globe && globe.key === key) return globe;
    const size = Math.ceil(r * 2 + 4), px = Math.max(1, Math.ceil(size * DPR));
    const c = makeCanvas(px, px);
    const g = c.getContext('2d');
    if (!g) return null;
    g.scale(px / size, px / size);
    const cx = size / 2;
    const fill = g.createRadialGradient(cx - 0.32 * r, cx - 0.4 * r, 0.05 * r, cx, cx, r);
    fill.addColorStop(0, '#fff'); fill.addColorStop(0.47, '#fff7f4'); fill.addColorStop(0.81, '#ffd5c8');
    fill.addColorStop(0.935, '#ffac92'); fill.addColorStop(0.975, '#ffdacc'); fill.addColorStop(1, '#fff');
    g.beginPath(); g.arc(cx, cx, r, 0, TURN); g.fillStyle = fill; g.fill();
    g.strokeStyle = '#ff997f'; g.lineWidth = (0.86 * S) / 66; g.stroke();
    globe = { key, canvas: c, size };
    return globe;
  }
  // the glass nucleus behind the idle sphere, with meridians that turn with it
  function nucleus(alpha, mix) {
    if (alpha < 0.01) return;
    const r = S * CORE_R * 1.015;
    ctx.save(); ctx.globalAlpha = alpha;
    shine(GX, GY, r * 1.64, '#fff3ef');
    if (mix > 0.005) {
      ctx.globalAlpha = alpha * mix;
      const glass = globeSprite(r);
      if (glass) ctx.drawImage(glass.canvas, snap(GX - glass.size / 2), snap(GY - glass.size / 2), glass.size, glass.size);
      ctx.beginPath();
      const phi = spinAng + 0.2;
      for (let i = 0; i < 10; i++) {
        const theta = phi + (i * Math.PI) / 10;
        for (let j = 0; j <= 50; j++) {
          const a = (j / 50) * TURN;
          proj(CORE_R * Math.cos(a) * Math.cos(theta), CORE_R * Math.sin(a), CORE_R * Math.cos(a) * Math.sin(theta), tmp);
          if (j) ctx.lineTo(tmp.x, tmp.y); else ctx.moveTo(tmp.x, tmp.y);
        }
      }
      ctx.strokeStyle = 'rgba(216,45,16,.22)'; ctx.lineWidth = (0.63 * S) / 66; ctx.stroke();
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- frame
  let warp = 0, warpT = 0;
  let boot = still ? 1 : firstVisit ? 0 : 0.45;
  const t0 = performance.now();
  let last = t0, time = 0, gridOff = 0;
  let capCur = -1, capPrev = -1, capT = 1;
  let globeAmount = 1;

  function draw(now) {
    frameNo++;
    const rawMs = now - last;
    last = now;
    const dt = still ? 0 : Math.min(0.05, Math.max(0, rawMs / 1000));
    if (!still && rawMs > 0 && rawMs < 200) watchdog(rawMs);
    time += dt;
    if (!still) boot = Math.min(1, boot + dt * 0.84);
    const ig = 1 - Math.pow(1 - boot, 3);

    // the camera drifts with the pointer and dives into the gate on launch
    warp += (warpT - warp) * (1 - Math.exp(-dt * (warpT ? 1.7 : 7)));
    const live = 1 - warp;
    const kCam = 1 - Math.exp(-dt * 3.2);
    if (still) {
      yaw = 0.82; pitch = -0.145;
    } else {
      yaw += (0.82 + (mx - 0.5) * 0.21 - warp * 0.68 - yaw) * kCam;
      pitch += (-0.145 + (my - 0.5) * 0.105 + warp * 0.14 - pitch) * kCam;
    }
    lastYaw = prevYaw; prevYaw = yaw;
    D = 10 - warp * 9.2 + (1 - ig) * 6;
    cyw = Math.cos(yaw); syw = Math.sin(yaw); cp = Math.cos(pitch); sp = Math.sin(pitch);
    // the scanner chord's height: points it passes light up
    const ys = RG * 0.96 * Math.sin(time * 1.15);

    ctx.clearRect(sceneLeft - 1, 0, W - sceneLeft + 2, H);

    // floor grid, scrolling with the data, fading out from the gate. The fade is
    // radial; rather than a gradient (per-pixel work on a CPU) each line is cut in
    // pieces and each piece gets one flat shade for its distance from the centre.
    proj(0, FLOOR_Y, 0, tmp3);
    {
      const fx = tmp3.x, fy = tmp3.y, reach = S * 14;
      const paths = floorPaths;
      for (let k = 0; k < FLOOR_SHADES; k++) paths[k] = new Path2D();
      const piece = (x0, y0, x1, y1) => {
        const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy), n = Math.max(1, Math.ceil(len / (reach / 10)));
        for (let i = 0; i < n; i++) {
          const ax = x0 + (dx * i) / n, ay = y0 + (dy * i) / n, bx = x0 + (dx * (i + 1)) / n, by = y0 + (dy * (i + 1)) / n;
          const f = 1 - Math.hypot((ax + bx) / 2 - fx, (ay + by) / 2 - fy) / reach;
          if (f <= 0) continue;
          const k = Math.min(FLOOR_SHADES - 1, (f * FLOOR_SHADES) | 0);
          paths[k].moveTo(ax, ay); paths[k].lineTo(bx, by);
        }
      };
      for (let z = -7.2; z <= 7.21; z += 1.2) {
        proj(-14, FLOOR_Y, z, tmp); proj(12, FLOOR_Y, z, tmp2);
        if (tmp.ok && tmp2.ok) piece(tmp.x, tmp.y, tmp2.x, tmp2.y);
      }
      gridOff = (gridOff + dt * (1.1 + warp * 8)) % 1.5;
      for (let x = -15 + gridOff; x <= 13; x += 1.5) {
        proj(x, FLOOR_Y, -7.2, tmp); proj(x, FLOOR_Y, 7.2, tmp2);
        if (tmp.ok && tmp2.ok) piece(tmp.x, tmp.y, tmp2.x, tmp2.y);
      }
      ctx.lineWidth = Math.max(hair(), Z);
      ctx.lineCap = 'butt';
      for (let k = 0; k < FLOOR_SHADES; k++) {
        ctx.strokeStyle = rgb(INK, 0.055 * ig * ((k + 0.5) / FLOOR_SHADES));
        ctx.stroke(paths[k]);
      }
    }

    const reveal = ig * smooth01(live * 2);
    flowField(reveal);
    fieldBits(reveal);
    dial(false, reveal);
    const idle = hoverShape === 0 ? 1 : 0;
    globeAmount = still ? idle : globeAmount + (idle - globeAmount) * (1 - Math.exp(-dt * 5));
    nucleus(reveal, globeAmount);

    // the core
    {
      const shapeNow = hoverShape;
      if (shapeNow !== lastShape) { lastShape = shapeNow; morphT = 0; }
      morphT += dt;
      const tgt = ctgt[shapeNow] || ctgt[0];
      // the shield turns to face the camera and sways; everything else spins
      if (shapeNow === 5) {
        const want = yaw + Math.PI / 2 + Math.sin(time * 0.8) * 0.25;
        const d = ((((want - spinAng) % TURN) + Math.PI * 3) % TURN) - Math.PI;
        spinAng += still ? d : d * (1 - Math.exp(-dt * 3));
      } else spinAng += dt * 0.28;
      const cs = Math.cos(spinAng), ss = Math.sin(spinAng);
      const blow = 1 + warp * warp * 5;
      const lens = 105 * Z;
      const ptr = lx > -1e3 && !busy && !still && !dim;
      if (ptr) {
        if (lensA < 0.01) { lensX = lx; lensY = ly; }
        const kL = 1 - Math.exp(-dt * 14);
        lensX += (lx - lensX) * kL; lensY += (ly - lensY) * kL;
      }
      lensA += ((ptr ? 1 : 0) - lensA) * (1 - Math.exp(-dt * 6));
      for (const g of cb) for (const a of g) a.n = 0;
      // detail changes ease in, so the cloud never pops to half density
      const targetDensity = dim ? 0.5 : lite ? 0.69 : 1;
      density = still ? targetDensity : density + (targetDensity - density) * (1 - Math.exp(-dt * 4));
      const liteK = 1 + 0.36 * (1 - density);
      const ruleOn = shapeNow === 3 ? 1 : 0;
      ruleMix = still ? ruleOn : ruleMix + (ruleOn - ruleMix) * (1 - Math.exp(-dt * 3));
      if (!still && (ruleMix > 0.01 || pulses.length)) stepRules(dt);
      const beat = Math.max(0, 1 - (time - ruleBeat) / 0.4) ** 2;
      for (let i = 0; i < CN; i++) {
        const oi = i * 3;
        // a ripple sweeps along the gate axis; each point settles on an exact
        // critically damped spring, so the timing is the same at any refresh rate
        const elapsed = Math.min(dt, morphT - cdelay[i]);
        if (elapsed > 0 && morphT < 2.8) {
          const w = cspd[i], decay = Math.exp(-w * elapsed);
          for (let j = oi; j < oi + 3; j++) {
            const offset = cpos[j] - tgt[j], impulse = cvel[j] + w * offset;
            cpos[j] = tgt[j] + (offset + impulse * elapsed) * decay;
            cvel[j] = (cvel[j] - w * impulse * elapsed) * decay;
          }
        }
        // physics runs for every point; lite only skips drawing a random share
        if (drawRank[i] > density) continue;
        let x0 = cpos[oi], y = cpos[oi + 1], z0 = cpos[oi + 2];
        let rc = 0, wsz = 1;
        if (ruleMix > 0.002) {
          const kd = RULES.kind[i], m = ruleMix;
          wsz = 1 + (RULE_W[kd] - 1) * m;
          if (kd === 1) {
            const s = 1 + m * (0.05 * Math.sin(time * 2.4) + 0.14 * beat);
            x0 *= s; y *= s; z0 *= s;
            if (m > 0.5 && x0 * x0 + y * y + z0 * z0 < 0.16) rc = 2;
          } else if (kd === 2) {
            const n = RULES.el[i], f = time - ruleFire[n];
            if (f < 0.6) {
              const e = 1 - f / 0.6, s = 1 + 0.7 * e * e * m, c = RULES.V[n];
              x0 = c[0] * CORE_R + (x0 - c[0] * CORE_R) * s;
              y = c[1] * CORE_R + (y - c[1] * CORE_R) * s;
              z0 = c[2] * CORE_R + (z0 - c[2] * CORE_R) * s;
              if (m > 0.5) { rc = ruleRed[n] ? 2 : 1; wsz *= 0.7; }
            }
          } else if (kd >= 3 && m > 0.5) {
            const e = RULES.el[i], h = kd === 3 ? spokeHead[e] : arcHead[e];
            const u = kd === 4 && arcDir[e] < 0 ? 1 - RULES.u[i] : RULES.u[i];
            if (u <= h && u > h - 0.2) { rc = 1; wsz *= 0.5 + 2.5 * (0.2 - (h - u)); }
          }
        }
        const x = (x0 * cs - z0 * ss) * blow, z = (x0 * ss + z0 * cs) * blow;
        proj(x, y * blow, z, tmp);
        if (!tmp.ok || tmp.x < -20 || tmp.x > W + 20 || tmp.y < -20 || tmp.y > H + 20) continue;
        let X = tmp.x, Y = tmp.y;
        if (lensA > 0.005) {
          const dx = X - lensX, dy = Y - lensY, d2 = dx * dx + dy * dy;
          if (d2 < lens * lens) {
            const d = Math.sqrt(d2) || 1, f = 1 - d / lens, push = f * f * (3 - 2 * f) * Math.min(d * 0.75, 25 * Z) * lensA;
            X += (dx / d) * push; Y += (dy / d) * push;
          }
        }
        const depth = Math.max(0, Math.min(1, 0.5 - tmp.z / (CORE_R * 2.4)));
        const flagged = time - cflag[i] < 2.6;
        const col = flagged ? 2 : rc || (Math.abs(y - ys) < 0.09 ? 1 : 0);
        const bk = cb[col][Math.min(3, Math.max(col ? 2 : 0, (depth * 4) | 0))];
        const size = (col ? 1.32 : 0.94) * wsz * (0.65 + depth * 1.3) * tmp.k * (S / 60) * liteK;
        bk.d[bk.n * 3] = X; bk.d[bk.n * 3 + 1] = Y; bk.d[bk.n * 3 + 2] = size; bk.n++;
      }
      for (let c = 0; c < 3; c++) for (let a = 0; a < CORE_ALPHA.length; a++) {
        const bk = cb[c][a]; if (!bk.n) continue;
        ctx.fillStyle = rgb(CORE_COLS[c], Math.min(1, CORE_ALPHA[a] * ig * 1.15));
        ctx.beginPath();
        for (let n = 0; n < bk.n; n++) { const s = bk.d[n * 3 + 2]; ctx.rect(bk.d[n * 3] - s / 2, bk.d[n * 3 + 1] - s / 2, s, s); }
        ctx.fill();
      }
    }

    // records
    for (const k of KINDS) for (const b of SB[k]) b.n = 0;
    for (const g of CB) for (const b of g) b.n = 0;
    const speed = 1 + warp * 7;
    for (const p of recs) {
      const step = p.v * dt * speed;
      if (p.state === 0) {
        p.x += step;
        if (p.x >= 0) {
          inbound(p, 0, time, tmp3);
          p.y0 = tmp3.y; p.z0 = tmp3.z;
          // the launch fly-through is a show, not throughput
          if (p.flag && warp < 0.2) { p.state = 2; p.age = 0; p.oa = Math.atan2(p.z0, p.y0); caught(); }
          else { p.state = 1; p.cross = time - p.x / (p.v * speed); p.x *= 1.3; }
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
        inbound(p, p.x - 0.49 * speed, time, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp2);
        kind = p.dirty ? 'dirty' : 'raw';
        a = Math.max(0, Math.min(1, (p.x - X0) / 4)) * (0.35 + (1 - p.x / X0) * 0.65);
      } else if (p.state === 1) {
        outbound(p, p.x, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp);
        outbound(p, p.x - 0.66 * speed, tmp3); proj(tmp3.x, tmp3.y, tmp3.z, tmp2);
        kind = 'clean';
        a = Math.min(1, (X1 - p.x) / 5);
      } else {
        // held records orbit the rim, then fade away
        const ang = p.oa + p.age * 1.6, r = RG * (1.02 + p.age * 0.02);
        const wob = Math.sin(p.age * 6) * 0.05;
        proj(wob, r * Math.cos(ang), r * Math.sin(ang), tmp);
        proj(wob, r * Math.cos(ang - 0.3), r * Math.sin(ang - 0.3), tmp2);
        kind = 'flag';
        a = Math.min(1, (3.4 - p.age) / 0.8);
      }
      if (!tmp.ok || !tmp2.ok) continue;
      const margin = 40 * Z;
      if ((tmp.x < sceneLeft - margin && tmp2.x < sceneLeft - margin) || (tmp.x > W + margin && tmp2.x > W + margin)
        || (tmp.y < -margin && tmp2.y < -margin) || (tmp.y > H + margin && tmp2.y > H + margin)) continue;
      const weight = smooth01(((dim ? 2.9 : 6.62 * density) - p.ph) * 3);
      if (weight <= 0) continue;
      a *= weight;
      a *= ig * (p.state === 2 ? 1 : smooth01(Math.abs(tmp.x - GX) / S - 1.05));
      if (a <= 0.02) continue;
      const b = SB[kind][Math.min(BUCKETS - 1, (a * BUCKETS) | 0)], q = b.n * 4;
      b.d[q] = tmp2.x; b.d[q + 1] = tmp2.y; b.d[q + 2] = tmp.x; b.d[q + 3] = tmp.y; b.n++;
      const separation = Math.abs(tmp.x - GX) / S;
      if (live > 0.25 && (separation > 1.38 || p.state === 2)) {
        pushChip(p, tmp.x, tmp.y, tmp.k, a * live * (p.state === 2 ? 1 : smooth01((separation - 1.38) / 0.52)));
      }
    }
    ctx.lineCap = 'butt';
    const drawSet = (set, col, w, boost) => {
      for (let i = 0; i < BUCKETS; i++) {
        const b = set[i]; if (!b.n) continue;
        ctx.beginPath();
        for (let n = 0; n < b.n; n++) { const q = n * 4; ctx.moveTo(b.d[q], b.d[q + 1]); ctx.lineTo(b.d[q + 2], b.d[q + 3]); }
        ctx.strokeStyle = rgb(col, Math.min(1, ((i + 1) / BUCKETS) * 0.85 * boost)); ctx.lineWidth = w; ctx.stroke();
      }
    };
    // trails sit back behind the chips, and come forward for the launch
    const tr = 0.31 + 0.69 * warp;
    drawSet(SB.raw, RAW, 1, 0.75 * tr);
    drawSet(SB.dirty, DIRTY, 1, 0.8 * tr);
    drawSet(SB.clean, BLUE, 1.1, 0.58 * tr);
    drawSet(SB.flag, FLAG, 2, 1.2 * tr);
    // one path per colour and brightness: a few fills instead of thousands of rectangles
    for (let c = 0; c < CHIP_COLS; c++) for (let a = 0; a < 4; a++) {
      const b = CB[c][a]; if (!b.n) continue;
      ctx.fillStyle = rgb(CHIP_RGB[c], Math.min(1, CHIP_AL[a] * CHIP_BOOST[c] * ig));
      ctx.beginPath();
      for (let n = 0; n < b.n; n++) {
        const q = n * 4;
        ctx.rect(b.d[q], b.d[q + 1], Math.max(1 / DPR, snap(b.d[q + 2])), Math.max(1 / DPR, snap(b.d[q + 3])));
      }
      ctx.fill();
    }

    drawBeams(ig * (1 - smooth01(warp / 0.32)));

    // the gate, front half
    const draw = Math.min(1, ig * 1.4);
    dial(true, reveal);
    ctx.lineCap = 'round';
    const arcsA = new Path2D(), arcsB = new Path2D();
    for (let i = 0; i < 3; i++) {
      const s0 = time * 0.6 + i * (TURN / 3);
      ringPath(RG * 1.19, s0, s0 + 0.55, 0, 24, arcsA);
      const s1 = -time * 0.9 + i * (TURN / 3) + 0.6;
      ringPath(RG * 0.877, s1, s1 + 0.32, 0, 16, arcsB);
    }
    ctx.strokeStyle = rgb(FLAG, 0.95 * ig); ctx.lineWidth = (2.8 * S) / 66; ctx.stroke(arcsA);
    ctx.strokeStyle = rgb(BLUE, 0.6 * ig); ctx.lineWidth = 1.6 * Z; ctx.stroke(arcsB);

    // ticks on the outer dial
    const ticks = new Path2D(), ticksBig = new Path2D();
    const rot = time * 0.05;
    for (let i = 0; i < 96; i++) {
      if (i / 96 > draw) break;
      const a = rot + (i / 96) * TURN;
      const long = i % 8 === 0;
      const r2 = RG * (1.25 + (long ? 0.1 : 0.045));
      proj(-0.15, RG * 1.25 * Math.cos(a), RG * 1.25 * Math.sin(a), tmp);
      proj(-0.15, r2 * Math.cos(a), r2 * Math.sin(a), tmp2);
      if (!tmp.ok || !tmp2.ok) continue;
      const t = long ? ticksBig : ticks;
      t.moveTo(tmp.x, tmp.y); t.lineTo(tmp2.x, tmp2.y);
    }
    ctx.lineWidth = Math.max(hair(), Z);
    ctx.strokeStyle = rgb(INK, 0.055 * ig); ctx.stroke(ticks);
    ctx.strokeStyle = rgb(INK, 0.42 * ig); ctx.stroke(ticksBig);

    // lamps riding the polished rim
    if (reveal > 0.2) {
      for (let i = 0; i < 3; i++) {
        const a = time * 0.6 + (i * TURN) / 3 + 0.55;
        proj(0, RG * 1.19 * Math.cos(a), RG * 1.19 * Math.sin(a), tmp);
        if (!tmp.ok) continue;
        ctx.globalAlpha = reveal;
        shine(tmp.x, tmp.y, 0.24 * S, '#ff775d');
        ctx.beginPath(); ctx.arc(tmp.x, tmp.y, 0.049 * S, 0, TURN);
        ctx.fillStyle = '#fff'; ctx.fill(); ctx.strokeStyle = '#ff4121'; ctx.lineWidth = (1.6 * S) / 66; ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
    // the scanner chord
    if (ig > 0.6) {
      const zs = Math.sqrt(Math.max(0, RG * RG - ys * ys));
      proj(0, ys, -zs, tmp); proj(0, ys, zs, tmp2);
      if (tmp.ok && tmp2.ok) {
        const al = Math.min(1, (ig - 0.6) * 2.5);
        const g = ctx.createLinearGradient(tmp.x, tmp.y, tmp2.x, tmp2.y);
        g.addColorStop(0, rgb(BLUE, 0)); g.addColorStop(0.5, rgb(BLUE, 0.7 * al)); g.addColorStop(1, rgb(BLUE, 0));
        ctx.strokeStyle = g;
        ctx.beginPath(); ctx.moveTo(tmp.x, tmp.y); ctx.lineTo(tmp2.x, tmp2.y);
        ctx.lineWidth = 1.5 * Z; ctx.stroke();
        ctx.globalAlpha = 0.12; ctx.lineWidth = 7 * Z; ctx.stroke(); ctx.globalAlpha = 1;
      }
    }
    // a caught record sends a ripple along the gate plane
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i];
      b.t += dt;
      if (b.t > 1.2) { bursts.splice(i, 1); continue; }
      const u = b.t / 1.2, e = 1 - Math.pow(1 - u, 3);
      ctx.strokeStyle = rgb(FLAG, Math.pow(1 - u, 1.6) * 0.31);
      ctx.lineWidth = (2 - u) * Z;
      ctx.stroke(ringPath(RG * (1.074 + e * 0.36), 0, TURN, 0, 96));
    }

    // a quiet caption over the gate names the suite under the pointer
    if (hoverSuite !== capCur) { capPrev = capCur; capCur = hoverSuite; capT = still ? 1 : 0; }
    capT = Math.min(1, capT + dt / 0.5);
    if (!dim) {
      const al = ig * live;
      proj(0, RG * 1.41, 0, tmp);
      if (tmp.ok && al > 0.02) {
        ctx.font = `700 ${10 * Z}px JohnsonText, Arial, sans-serif`;
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        if ('letterSpacing' in ctx) ctx.letterSpacing = 2.4 * Z + 'px';
        const e = 1 - Math.pow(1 - capT, 3);
        const ax = tmp.x, ay = tmp.y;
        if (e < 1) caption(capPrev, al * (1 - e), -6 * e, ax, ay);
        caption(capCur, al * e, 6 * (1 - e), ax, ay);
        if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      }
    }

  }

  function caption(i, a, dy, ax, ay) {
    if (a < 0.01) return;
    const s = suites[i];
    const label = s ? `${pad(i + 1)} · ${s.name}`.toUpperCase() : idleLabel;
    const tw = ctx.measureText(label).width;
    const x0 = snap(Math.max(heroR + 10, Math.min(ax - tw / 2 - 7 * Z, contentR - tw - 62 * Z)));
    // sub-pixel while it drifts, whole pixels once it rests
    const y = Math.max(topLimit + 10, ay - 9 * Z) + dy * Z;
    const y0 = Math.abs(dy) > 0.05 ? y : snap(y);
    ctx.fillStyle = s || idleAlert ? rgb([186, 25, 9], a) : rgb(INK, 0.82 * a);
    ctx.fillText(label, snap(x0 + 14 * Z), y0);
    ctx.fillStyle = rgb(FLAG, a);
    ctx.fillRect(x0, snap(y0 - 4 * Z), 8 * Z, Math.max(1.5 * Z, hair()));
  }


  function settle() {
    boot = 1;
    warp = lensA = 0;
    bursts.length = 0;
    capT = 1;
    cpos.set(ctgt[hoverShape] || ctgt[0]);
    cvel.fill(0);
    last = now0();
    draw(last);
  }
  const now0 = () => performance.now();

  // Everything the page can tell the renderer. Returns nothing; still mode
  // repaints at once, a running scene picks changes up on its next frame.
  function handle(m) {
    switch (m.t) {
      case 'layout': applyLayout(m); if (still) draw(now0()); break;
      case 'ptr':
        if (m.off) { mx = 0.5; my = 0.5; lx = ly = -1e4; }
        else { lx = m.lx; ly = m.ly; mx = m.mx; my = m.my; }
        break;
      case 'suites': suites = m.list || []; if (still) draw(now0()); break;
      case 'hover':
        if (m.i === hoverSuite && m.shape === hoverShape) break;
        hoverSuite = m.i; hoverShape = m.shape || 0;
        if (still) settle();
        break;
      case 'idle':
        idleLabel = String(m.text || 'VALIDATION GATE').toUpperCase(); idleAlert = !!m.alert;
        if (still) draw(now0());
        break;
      case 'still':
        if (!!m.on === still) break;
        still = !!m.on;
        if (still) settle(); else last = now0();
        break;
      case 'launch': busy = true; warpT = still || dim ? 0 : 1; break;
      case 'cancel': busy = false; warpT = 0; break;
      case 'rows': rowPaths = m.paths || []; break;
      case 'clock': rowClock = { at: m.at, wall: m.wall, running: m.running }; if (still) draw(now0()); break;
      case 'resume': last = now0(); break;
      default:
    }
  }

  return { handle, draw, isStill: () => still };
}
