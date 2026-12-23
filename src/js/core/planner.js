// Job planner: document + layer settings + device → machine-space operation list.
// ops: {k:'move',x,y} rapid | {k:'cut',x,y,p,f} burn (p = 0..1 of full power) |
//      {k:'z',z} | {k:'air',on} | {k:'layer',L} | {k:'pass',n,of} | {k:'comment',text}
import * as G from './geom.js';
import { leaves, worldPolys, imageCorners } from './shapes.js';
import { scanFill } from './fill.js';
import { orderPaths } from './optimize.js';
import { offsetPolys } from './clip.js';
import { processImage } from './image.js';
import { LAYER_MODES } from './settings.js';

/**
 * opts: { selectedOnly, getImage(assetId) → {gray,w,h}, currentPos: {x,y}, prefs, device }
 * returns { ops, worldBox, machineBox, warnings, map(wx,wy) }
 */
export function planJob(doc, opts) {
  const { device, prefs } = opts;
  const tol = prefs.curveTolerance || 0.02;
  const warnings = [];
  const roots = opts.selectedOnly ? doc.selected() : doc.shapes;

  // gather leaves by layer
  const byLayer = new Map();
  for (const root of roots) {
    for (const { s, m, pm } of leaves(root)) {
      const L = doc.layer(s.layer);
      if (!L.output) continue;
      if (!byLayer.has(s.layer)) byLayer.set(s.layer, []);
      byLayer.get(s.layer).push({ s, m, pm, root });
    }
  }
  // job bounds in world space
  let wb = G.emptyBox();
  for (const list of byLayer.values()) for (const { s, m, pm } of list) {
    if (s.type === 'image') for (const p of imageCorners(s, m)) G.boxAdd(wb, p[0], p[1]);
    else for (const p of worldPolys(s, pm, tol)) for (const q of p.pts) G.boxAdd(wb, q[0], q[1]);
  }
  const map = makeMapper(wb, device, prefs, opts.currentPos);
  if (!G.boxValid(wb)) return { ops: [], worldBox: wb, machineBox: null, warnings: ['Nothing to output. Check that layers have Output enabled.'], map };

  const ops = [];
  let pos = map.inverse(0, 0); // world position of machine origin (start of travel optimisation)
  const order = doc.layerOrder.filter(i => byLayer.has(i));
  for (const li of order) {
    const L = doc.layer(li);
    const items = byLayer.get(li);
    const speed = Math.max(1, +L.speed || 1000);
    const power = clamp01((+L.power || 0) / 100);
    const passes = Math.max(1, Math.round(+L.passes || 1));
    ops.push({ k: 'layer', L: { index: L.index, name: L.name, mode: L.mode, speed, power: L.power, passes } });
    if (device.airAssist) ops.push({ k: 'air', on: !!L.air });

    // geometry for this layer (computed once, reused per pass)
    let block = [];
    if (L.mode === 'image') {
      for (const it of items) {
        if (it.s.type !== 'image') continue;
        const img = opts.getImage && opts.getImage(it.s.asset);
        if (!img) { warnings.push('Image data not loaded for an image; it was skipped.'); continue; }
        block.push(...rasterOps(it.s, it.m, img, L, speed, power));
      }
      const vec = items.filter(it => it.s.type !== 'image');
      if (vec.length) block.push(...fillOps(vec, L, speed, power, tol, warnings, pos));
    } else {
      const vec = items.filter(it => it.s.type !== 'image');
      if (items.length !== vec.length) warnings.push(`Layer ${L.name}: images are only engraved on Image layers; ${items.length - vec.length} image(s) skipped.`);
      if (L.mode === 'fill') block = fillOps(vec, L, speed, power, tol, warnings, pos);
      else if (L.mode === 'offset') block = offsetFillOps(vec, L, speed, power, tol, prefs, pos);
      else block = lineOps(vec, L, speed, power, tol, prefs, pos);
    }
    if (!block.length) continue;
    for (let pass = 0; pass < passes; pass++) {
      if (passes > 1) ops.push({ k: 'pass', n: pass + 1, of: passes });
      if (device.zEnabled) ops.push({ k: 'z', z: (+device.focusZ || 0) + (+L.zOffset || 0) - pass * (+L.zStep || 0) });
      for (const o of block) ops.push(o);
    }
    const last = lastXY(block); if (last) pos = last;
  }
  if (device.airAssist) ops.push({ k: 'air', on: false });

  // to machine coordinates
  const mb = G.emptyBox();
  for (const o of ops) if (o.x !== undefined) { const [x, y] = map(o.x, o.y); o.x = x; o.y = y; G.boxAdd(mb, x, y); }
  if (device.rotary?.enabled) warnings.push('Rotary enabled: Y moves are scaled for the rotary axis.');
  if (prefs.startFrom === 'absolute') {
    if (mb.minX < -0.001 || mb.minY < -0.001 || mb.maxX > device.width + 0.001 || mb.maxY > device.height + 0.001)
      warnings.push('Job extends outside the machine work area.');
  }
  return { ops, worldBox: wb, machineBox: mb, warnings, map };
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function lastXY(ops) { for (let i = ops.length - 1; i >= 0; i--) if (ops[i].x !== undefined) return [ops[i].x, ops[i].y]; return null; }

/** World (Y-down, bed-relative) → machine coordinates according to origin corner and start mode. */
export function makeMapper(wb, device, prefs, currentPos) {
  const right = device.origin === 'tr' || device.origin === 'br';
  const bottom = device.origin === 'bl' || device.origin === 'br';
  const sx = right ? -1 : 1, sy = bottom ? -1 : 1;
  let ox, oy, ax = 0, ay = 0;
  const rot = device.rotary?.enabled && device.rotary.mmPerRev > 0 && device.rotary.diameter > 0
    ? device.rotary.mmPerRev / (Math.PI * device.rotary.diameter) : 1;
  if (prefs.startFrom === 'absolute' || !G.boxValid(wb)) {
    ox = right ? device.width : 0; oy = bottom ? device.height : 0;
    const f = (wx, wy) => [round3(sx * (wx - ox)), round3(sy * (wy - oy) * rot)];
    f.inverse = (mx, my) => [mx / sx + ox, my / rot / sy + oy];
    return f;
  }
  [ax, ay] = G.boxAnchor(wb, prefs.jobOrigin[0], prefs.jobOrigin[1]);
  const cx = prefs.startFrom === 'current' && currentPos ? currentPos.x : 0;
  const cy = prefs.startFrom === 'current' && currentPos ? currentPos.y : 0;
  const f = (wx, wy) => [round3(sx * (wx - ax) + cx), round3(sy * (wy - ay) * rot + cy)];
  f.inverse = (mx, my) => [(mx - cx) / sx + ax, (my - cy) / rot / sy + ay];
  return f;
}
const round3 = v => Math.round(v * 1000) / 1000 || 0;

// ---------- LINE
function lineOps(items, L, speed, power, tol, prefs, pos) {
  let polys = [];
  for (const { s, pm } of items) polys.push(...worldPolys(s, pm, tol));
  if (L.kerf) {
    const closed = polys.filter(p => p.closed), open = polys.filter(p => !p.closed);
    polys = [...offsetPolys(closed, +L.kerf / 2, 'round', tol), ...open];
  }
  if (L.tabs && L.tabCount > 0 && L.tabSize > 0) polys = polys.flatMap(p => p.closed ? addTabs(p, +L.tabCount, +L.tabSize) : [p]);
  const ordered = orderPaths(polys, pos, prefs.optimize);
  const out = [];
  for (const p of ordered) {
    const pts = p.pts;
    out.push({ k: 'move', x: pts[0][0], y: pts[0][1] });
    for (let i = 1; i < pts.length; i++) out.push({ k: 'cut', x: pts[i][0], y: pts[i][1], p: power, f: speed });
    if (p.closed) out.push({ k: 'cut', x: pts[0][0], y: pts[0][1], p: power, f: speed });
  }
  return out;
}

// Split a closed loop into open pieces leaving `count` gaps of `size` mm (holding tabs).
function addTabs(p, count, size) {
  const pts = [...p.pts, p.pts[0]];
  const segL = []; let total = 0;
  for (let i = 1; i < pts.length; i++) { const l = G.dist(pts[i - 1], pts[i]); segL.push(l); total += l; }
  if (total < count * size * 3) return [p];
  const gaps = [];
  for (let k = 0; k < count; k++) { const c = (k + 0.5) * total / count; gaps.push([c - size / 2, c + size / 2]); }
  const at = d => { let acc = 0; for (let i = 0; i < segL.length; i++) { if (acc + segL[i] >= d) { const t = segL[i] ? (d - acc) / segL[i] : 0; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t]; } acc += segL[i]; } return pts[pts.length - 1]; };
  const pieces = [];
  const ranges = [];
  let startD = gaps[gaps.length - 1][1] - total; // wrap
  for (const g of gaps) { ranges.push([startD, g[0]]); startD = g[1]; }
  for (const [a, b] of ranges) {
    const piece = [];
    const A = a < 0 ? a + total : a;
    const len = b - a;
    piece.push(at(A));
    // add vertices between
    let acc = 0; const verts = [];
    for (let i = 0; i < segL.length; i++) { acc += segL[i]; verts.push([acc, pts[i + 1]]); }
    const inRange = d => { let x = d - A; if (x < 0) x += total; return x > 0 && x < len; };
    const sorted = verts.filter(([d]) => inRange(d)).sort((u, v) => { let x = u[0] - A; if (x < 0) x += total; let y = v[0] - A; if (y < 0) y += total; return x - y; });
    for (const [, v] of sorted) piece.push(v);
    piece.push(at((A + len) % total));
    pieces.push({ pts: piece, closed: false });
  }
  return pieces;
}

// ---------- FILL (scanline)
function fillOps(items, L, speed, power, tol, warnings, pos) {
  const groups = [];
  if (L.fillGroup === 'each') {
    const byRoot = new Map();
    for (const it of items) { if (!byRoot.has(it.root)) byRoot.set(it.root, []); byRoot.get(it.root).push(it); }
    groups.push(...byRoot.values());
  } else groups.push(items);
  const out = [];
  let openCount = 0;
  // order groups by nearest
  const blocks = groups.map(g => {
    const polys = [];
    for (const { s, pm } of g) for (const p of worldPolys(s, pm, tol)) { if (p.closed) polys.push(p); else openCount++; }
    return polys;
  }).filter(p => p.length);
  let cur = pos;
  const remaining = blocks.map(b => ({ b, box: G.boxOfPolys(b) }));
  while (remaining.length) {
    remaining.sort((a, b) => G.dist(cur, [a.box.minX, a.box.minY]) - G.dist(cur, [b.box.minX, b.box.minY]));
    const { b } = remaining.shift();
    const angles = [+L.angle || 0];
    if (L.crossHatch) angles.push((+L.angle || 0) + 90);
    for (const ang of angles) {
      const rows = scanFill(b, { interval: +L.interval || 0.1, angle: ang, bidir: L.bidir !== false });
      emitRows(out, rows, +L.overscan || 0, speed, () => power);
    }
    const l = lastXY(out); if (l) cur = l;
  }
  if (openCount) warnings.push(`Layer ${L.name}: ${openCount} open shape(s) cannot be filled and were skipped.`);
  return out;
}

// rows: [[x0,y0,x1,y1],...] per row (segments already directed). Adds overscan & gap handling.
function emitRows(out, rows, overscan, speed, powerOf) {
  for (const row of rows) {
    if (!row.length) continue;
    const [x0, y0, x1, y1] = row[0];
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const ux = (x1 - x0) / len, uy = (y1 - y0) / len;
    out.push({ k: 'move', x: x0 - ux * overscan, y: y0 - uy * overscan });
    if (overscan > 0) out.push({ k: 'cut', x: x0, y: y0, p: 0, f: speed });
    let prevEnd = null;
    for (const seg of row) {
      if (prevEnd) {
        const gap = Math.hypot(seg[0] - prevEnd[0], seg[1] - prevEnd[1]);
        if (gap > Math.max(10, overscan * 4)) {
          if (overscan > 0) out.push({ k: 'cut', x: prevEnd[0] + ux * overscan, y: prevEnd[1] + uy * overscan, p: 0, f: speed });
          out.push({ k: 'move', x: seg[0] - ux * overscan, y: seg[1] - uy * overscan });
          if (overscan > 0) out.push({ k: 'cut', x: seg[0], y: seg[1], p: 0, f: speed });
        } else out.push({ k: 'cut', x: seg[0], y: seg[1], p: 0, f: speed });
      }
      out.push({ k: 'cut', x: seg[2], y: seg[3], p: powerOf(seg), f: speed });
      prevEnd = [seg[2], seg[3]];
    }
    if (overscan > 0) out.push({ k: 'cut', x: prevEnd[0] + ux * overscan, y: prevEnd[1] + uy * overscan, p: 0, f: speed });
  }
}

// ---------- OFFSET FILL
function offsetFillOps(items, L, speed, power, tol, prefs, pos) {
  const polys = [];
  for (const { s, pm } of items) for (const p of worldPolys(s, pm, tol)) if (p.closed) polys.push(p);
  const interval = Math.max(0.02, +L.interval || 0.1);
  const rings = [];
  let d = -interval / 2;
  for (let i = 0; i < 5000; i++) {
    const r = offsetPolys(polys, d, 'round', Math.min(tol, interval / 4));
    if (!r.length) break;
    rings.push(...r);
    d -= interval;
  }
  return ringsToOps(orderPaths(rings, pos, { ...prefs.optimize, innerFirst: false }), speed, power);
}
function ringsToOps(rings, speed, power) {
  const out = [];
  for (const p of rings) {
    out.push({ k: 'move', x: p.pts[0][0], y: p.pts[0][1] });
    for (let i = 1; i < p.pts.length; i++) out.push({ k: 'cut', x: p.pts[i][0], y: p.pts[i][1], p: power, f: speed });
    out.push({ k: 'cut', x: p.pts[0][0], y: p.pts[0][1], p: power, f: speed });
  }
  return out;
}

// ---------- IMAGE RASTER
/** Burn map for an image shape at the layer's interval, in the image's local grid. */
export function imageBurnMap(s, m, img, L) {
  const interval = Math.max(0.02, +L.interval || 0.1);
  const wx = Math.hypot(m[0], m[1]) * s.w, hy = Math.hypot(m[2], m[3]) * s.h;
  const cols = Math.max(1, Math.round(wx / interval)), rows = Math.max(1, Math.round(hy / interval));
  const mode = L.passThrough ? 'grayscale' : (L.dither || 'floyd');
  const burn = processImage(img.gray, img.w, img.h, cols, rows, s.adjust || {}, mode);
  return { burn, cols, rows, mode };
}

function rasterOps(s, m, img, L, speed, power) {
  const { burn, cols, rows, mode } = imageBurnMap(s, m, img, L);
  const interval = Math.max(0.02, +L.interval || 0.1);
  const minP = clamp01((+L.minPower || 0) / 100);
  const gray = mode === 'grayscale';
  const im = G.inv(m);
  const corners = imageCorners(s, m);
  const b = G.emptyBox(); for (const p of corners) G.boxAdd(b, p[0], p[1]);
  const nx = Math.max(1, Math.round((b.maxX - b.minX) / interval)), ny = Math.max(1, Math.round((b.maxY - b.minY) / interval));
  const px = (b.maxX - b.minX) / nx, py = (b.maxY - b.minY) / ny;
  const sample = (wx, wy) => {
    const [lx, ly] = G.apply(im, wx, wy);
    const i = Math.floor(lx / s.w * cols), j = Math.floor(ly / s.h * rows);
    if (i < 0 || j < 0 || i >= cols || j >= rows) return 0;
    return burn[j * cols + i];
  };
  // quantise power to 1/1000 steps to merge runs
  const q = v => v <= 0.0005 ? 0 : gray ? Math.round((minP + v * (power - minP)) * 1000) / 1000 : power;
  const rowsOut = [];
  for (let r = 0; r < ny; r++) {
    const y = b.minY + (r + 0.5) * py;
    const runs = []; let cur = null;
    for (let c = 0; c < nx; c++) {
      const x0 = b.minX + c * px;
      const v = q(sample(x0 + px / 2, y));
      if (cur && cur.p === v) cur.x1 = x0 + px;
      else { cur = { x0, x1: x0 + px, p: v }; runs.push(cur); }
    }
    while (runs.length && runs[0].p === 0) runs.shift();
    while (runs.length && runs[runs.length - 1].p === 0) runs.pop();
    if (runs.length) rowsOut.push({ y, runs });
  }
  const out = [];
  const overscan = +L.overscan || 0;
  rowsOut.forEach((row, idx) => {
    const rev = L.bidir !== false && idx % 2 === 1;
    const runs = rev ? row.runs.slice().reverse().map(u => ({ x0: u.x1, x1: u.x0, p: u.p })) : row.runs;
    const dir = rev ? -1 : 1;
    out.push({ k: 'move', x: runs[0].x0 - dir * overscan, y: row.y });
    if (overscan > 0) out.push({ k: 'cut', x: runs[0].x0, y: row.y, p: 0, f: speed });
    for (const u of runs) out.push({ k: 'cut', x: u.x1, y: row.y, p: u.p, f: speed });
    if (overscan > 0) out.push({ k: 'cut', x: runs[runs.length - 1].x1 + dir * overscan, y: row.y, p: 0, f: speed });
  });
  return out;
}

export function layerSummary(L) {
  return `${LAYER_MODES[L.mode] || L.mode} · ${L.speed} mm/min · ${L.power}%` + (L.passes > 1 ? ` · ${L.passes} passes` : '');
}
